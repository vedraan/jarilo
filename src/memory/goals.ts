// ─── Goals ──────────────────────────────────────────────────────────
// Goals are ordinary memories tagged `goal:{status}` — there is no separate
// Qdrant kind for them. What makes them different is their lifecycle: a goal
// is a long-lived record that gets *revised* (progress noted, status changed),
// not a fact that gets superseded.
//
// Before v0.3 every memory_goal call wrote a new point, so a goal touched
// three times existed as three active memories with corrections crammed into
// the content text, all of them showing up in Active Goals. Goals now have a
// stable identity: `goalId` is the Qdrant point ID, and updates mutate that
// point in place — no new point, no supersede chain, createdAt preserved.
//
// Shared deliberately: the MCP memory_goal handler and the background capture
// pipeline (which emits goalUpdates from transcripts) both go through
// updateGoal(), so there is exactly one implementation of "revise a goal".

import type { Memory } from '../types/memory.js';
import { isPatternTagged } from '../types/memory.js';
import { DUPLICATE_SIMILARITY } from '../types/memory.js';
import { embed } from './embeddings.js';
import { storeMemory, findNearDuplicate, LOG_CONTENT_LIMIT } from './store.js';
import { SCOPE_TAG_PREFIX, writtenTags } from '../scope.js';
import { recacheMemory } from '../cache/redis.js';
import { createLogger } from '../logger.js';
import { db } from './db.js';

const log = createLogger('goals');

export type GoalStatus = 'active' | 'completed' | 'abandoned';

/** Separator between a goal's description and its latest progress note. */
const PROGRESS_SEPARATOR = ' — ';

/**
 * Importance by status. Active goals should surface strongly; closed ones stay
 * retrievable as history but stop competing for space in the context window.
 */
function importanceFor(status: GoalStatus): number {
  return status === 'active' ? 0.8 : 0.5;
}

function sentimentFor(status: GoalStatus): Memory['sentiment'] {
  if (status === 'completed') return 'positive';
  if (status === 'abandoned') return 'negative';
  return 'neutral';
}

/** Compose the displayed content from a description and an optional progress note. */
function composeContent(description: string, progress?: string): string {
  return progress ? `${description}${PROGRESS_SEPARATOR}${progress}` : description;
}

/**
 * Recover a goal's description from a stored point.
 *
 * Goals written by this module keep the bare description in a dedicated
 * `goalDescription` payload field, so a progress-only update (the pipeline
 * emits `{goalId, progress, status}` with no description) can rewrite the
 * progress note without mangling the description.
 *
 * Goals written before v0.3 have no such field, so fall back to splitting the
 * content on the first progress separator. That is a heuristic — a description
 * containing " — " itself would split early — which is exactly why new writes
 * store the field explicitly.
 */
function readDescription(payload: Record<string, unknown>): string {
  const explicit = payload.goalDescription;
  if (typeof explicit === 'string' && explicit.length) return explicit;

  const content = (payload.content as string) ?? '';
  const idx = content.indexOf(PROGRESS_SEPARATOR);
  return idx === -1 ? content : content.slice(0, idx);
}

/** Replace any `goal:*` tag with `goal:{status}`, leaving other tags untouched. */
function withGoalStatusTag(tags: string[], status: GoalStatus): string[] {
  const kept = tags.filter((t) => !t.startsWith('goal:'));
  return [...kept, `goal:${status}`];
}

export interface GoalRecord {
  id: string;
  content: string;
  status: GoalStatus;
  created: boolean;
}

/**
 * Update an existing goal in place.
 *
 * Mutates the point identified by `goalId`: rewrites content, swaps the
 * `goal:*` status tag, stamps `progressAt`, and re-embeds only when the
 * content actually changed. `createdAt` is preserved — a goal revised today
 * is still a goal set in April, and staleness is measured from `progressAt`.
 *
 * @param input.description - Restated description. Omit to keep the existing one.
 * @param input.progress - New progress note. Omit to keep the existing content's note.
 * @returns The updated record, or null if `goalId` does not exist or is not a
 *   goal that is still believed (never guess which goal was meant — the caller
 *   should report the miss).
 */
export async function updateGoal(input: {
  goalId: string;
  status: GoalStatus;
  description?: string;
  progress?: string;
  /**
   * The project of the session making the change; `null` when it has none. The
   * goal is written with the tags that session may write (writtenTags()).
   * Undefined is a caller that is not a session, and the tags are kept.
   */
  sessionProject?: string | null;
}): Promise<GoalRecord | null> {
  const now = new Date().toISOString();

  const points = await db.retrieve({
    ids: [input.goalId],
    with_payload: true,
    with_vector: false,
  });

  if (!points.length) {
    log.warn('updateGoal: no such goal', { goalId: input.goalId });
    return null;
  }

  const payload = points[0].payload as Record<string, unknown>;

  // A pattern id is not a goal id. Without this, memory_goal handed a pattern's
  // id would rewrite its content and tags and disarm it (v0.4).
  if (isPatternTagged(payload.tags as string[] | undefined)) {
    log.warn('updateGoal: refused, the id is a pattern', { goalId: input.goalId });
    return null;
  }

  // Only a goal, and only one still believed. An ordinary fact handed in here
  // became a goal, and a retired record was rewritten and reported as updated.
  const isGoal = (payload.tags as string[] | undefined)?.some((t) => t.startsWith('goal:')) === true;
  if (!isGoal || !(Number(payload.confidence ?? 0) > 0)) {
    log.warn('updateGoal: refused, the id is not an active-set goal', { goalId: input.goalId });
    return null;
  }

  const oldContent = (payload.content as string) ?? '';
  const description = input.description ?? readDescription(payload);

  // A progress-only call keeps whatever note is already there; passing a new
  // progress note replaces it rather than appending, so a goal's content stays
  // a current statement instead of an accreting changelog.
  const existingProgress = (() => {
    const idx = oldContent.indexOf(PROGRESS_SEPARATOR);
    return idx === -1 ? undefined : oldContent.slice(idx + PROGRESS_SEPARATOR.length);
  })();
  const progress = input.progress ?? existingProgress;

  const content = composeContent(description, progress);
  // Without the mark that released it. A goal whose text has just been
  // rewritten is not the record the operator released; releasing it again is
  // one command, and is a decision.
  //
  // Which is why no other private project's tag may stay: without the release
  // it would hide the goal from the very session that has just rewritten it.
  const kept = withGoalStatusTag((payload.tags as string[]) ?? [], input.status)
    .filter((tag) => !tag.startsWith(SCOPE_TAG_PREFIX));
  const tags = input.sessionProject === undefined ? kept : writtenTags(input.sessionProject, kept);

  const updated: Record<string, unknown> = {
    content,
    goalDescription: description,
    tags,
    importance: importanceFor(input.status),
    sentiment: sentimentFor(input.status),
    progressAt: now,
  };

  await db.setPayload({ points: [input.goalId], payload: updated });

  // Re-embed only on a real content change — embedding is the expensive part
  // and a pure status flip leaves the text identical.
  if (content !== oldContent) {
    const vector = await embed(content, 'document');
    // updateVectors, not upsert: upsert would replace the point and drop the
    // payload we just wrote.
    await db.updateVectors({
      points: [{ id: input.goalId, vector }],
    });
  }

  await recacheMemory(input.goalId, {
    content,
    tags,
    importance: importanceFor(input.status),
    progressAt: now,
  });

  log.info('goal updated in place', {
    goalId: input.goalId,
    status: input.status,
    reEmbedded: content !== oldContent,
    content: content.slice(0, LOG_CONTENT_LIMIT),
  });

  return { id: input.goalId, content, status: input.status, created: false };
}

/**
 * Create a goal, or fold the request into an existing goal it duplicates.
 *
 * Without a goalId we cannot know whether this is a brand-new commitment or a
 * restatement of one already on the board, so we check similarity against
 * *goal-tagged memories only*. Comparing against the whole collection was
 * wrong in both directions: an unrelated nearby fact could block a real goal,
 * and a restated goal could slip past because some fact was nearer than the
 * goal it duplicates.
 *
 * A match at or above the threshold is treated as an update to that goal
 * rather than a second copy of it — the failure mode we are removing is two
 * active goals saying the same thing.
 */
export async function createOrUpdateGoal(input: {
  description: string;
  status: GoalStatus;
  progress?: string;
  tags: string[];
  /**
   * The project of the session that states the goal; `null` when it has none.
   * A goal is folded only into one of the same domain — see sameDomain().
   * Undefined compares with every goal.
   */
  sessionProject?: string | null;
}): Promise<GoalRecord> {
  const now = new Date().toISOString();
  const content = composeContent(input.description, input.progress);
  const embedding = await embed(content, 'document');

  // Match against goals of any status: restating a completed goal should
  // reopen that record, not create a parallel active twin.
  for (const status of ['active', 'completed', 'abandoned'] as const) {
    const match = await findNearDuplicate(embedding, DUPLICATE_SIMILARITY, {
      tags: [`goal:${status}`],
      // Folding writes this session's words into that record and answers with
      // what the record says. Only inside one domain: not into a private
      // project's goal from elsewhere, and not into a public goal from a
      // private project's session. Otherwise it is a new goal.
      ...(input.sessionProject !== undefined ? { domainOf: input.sessionProject } : {}),
    });
    if (match) {
      log.info('goal create folded into existing goal', {
        goalId: match.memory.id,
        score: match.score.toFixed(3),
      });
      const updated = await updateGoal({
        goalId: match.memory.id,
        status: input.status,
        description: input.description,
        progress: input.progress,
        sessionProject: input.sessionProject,
      });
      if (updated) return updated;
      // The goal vanished between the match and the update (pruned mid-call).
      // Fall through and create it.
      break;
    }
  }

  const memory = await storeMemory({
    content,
    tier: 'mid',
    tags: withGoalStatusTag(input.tags, input.status),
    sessionId: `session-${Date.now()}`,
    importance: importanceFor(input.status),
    embedding,
    sentiment: sentimentFor(input.status),
    progressAt: now,
  });

  // storeMemory does not know about goalDescription (it is goal-specific, not
  // part of the Memory contract), so stamp it here.
  await db.setPayload({
    points: [memory.id],
    payload: { goalDescription: input.description },
  });

  log.info('goal created', { goalId: memory.id, status: input.status });
  return { id: memory.id, content, status: input.status, created: true };
}
