/**
 * assistantQuestionBank/{q01..q70}: one doc per standard question (no, topic, report, question, movement,
 * signal?, group?). Read by GET /question-bank; written only by scripts/seedAssistantQuestions.mjs.
 */

import admin from 'firebase-admin'
import { getFirestore } from 'firebase-admin/firestore'
import { questionId } from './assistant/questionBank.js'

if (admin.apps.length === 0) admin.initializeApp({ projectId: 'dev-cogniglob' })
const db = getFirestore(admin.app(), 'groww-dashboard')
const COLLECTION = 'assistantQuestionBank'

export async function listQuestionBank() {
  const snapshot = await db.collection(COLLECTION).get()
  return snapshot.docs.map((doc) => doc.data())
}

/** Idempotent: the doc id comes from the row number, so re-running overwrites rather than duplicates. */
export async function seedQuestionBank(rows) {
  const batch = db.batch()
  for (const row of rows) batch.set(db.collection(COLLECTION).doc(questionId(row.no)), row)
  await batch.commit()
  return rows.length
}

/**
 * Deletes the docs whose id is not in `keepIds` (questions removed from or renamed in the JSON), so they stop
 * being served: GET /question-bank reads Firestore first. `dryRun` only lists them. Returns the ids.
 */
export async function pruneQuestionBank(keepIds, { dryRun = false } = {}) {
  const keep = new Set(keepIds)
  const snapshot = await db.collection(COLLECTION).get()
  const stale = snapshot.docs.filter((doc) => !keep.has(doc.id))
  if (!dryRun) {
    for (let i = 0; i < stale.length; i += 400) {
      const batch = db.batch()
      stale.slice(i, i + 400).forEach((doc) => batch.delete(doc.ref))
      await batch.commit()
    }
  }
  return stale.map((doc) => doc.id)
}
