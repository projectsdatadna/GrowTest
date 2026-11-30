/**
 * Seeds the assistant's standard question bank (data/assistantQuestions.json) into Firestore
 * (assistantQuestionBank/q01..q70). Idempotent: re-running overwrites the same docs, and docs that are no longer in
 * the JSON are deleted (GET /question-bank reads Firestore first, so a stale doc would keep being served).
 *
 * Needs Application Default Credentials (`gcloud auth application-default login`).
 * Usage: node functions/scripts/seedAssistantQuestions.mjs [--dry-run]   (--dry-run also lists the docs that would be deleted)
 */

import { BUNDLED_QUESTIONS, groupQuestionBank, questionId } from '../assistant/questionBank.js'

const dryRun = process.argv.includes('--dry-run')
const topics = groupQuestionBank(BUNDLED_QUESTIONS)
const count = topics.reduce((n, t) => n + t.reports.reduce((m, r) => m + r.questions.length, 0), 0)
if (count !== BUNDLED_QUESTIONS.length) {
  console.error(`${BUNDLED_QUESTIONS.length - count} row(s) in assistantQuestions.json are malformed - nothing written.`)
  process.exit(1)
}
for (const t of topics) console.log(`${t.topic}: ${t.reports.length} report(s), ${t.reports.reduce((m, r) => m + r.questions.length, 0)} question(s)`)
console.log(`${count} questions (${questionId(1)}..${questionId(count)}) -> assistantQuestionBank`)

const { seedQuestionBank, pruneQuestionBank } = await import('../assistantQuestionBankFirestoreClient.js')
const keepIds = BUNDLED_QUESTIONS.map((r) => questionId(r.no))
if (dryRun) {
  console.log('Dry run: nothing written.')
  try {
    const stale = await Promise.race([pruneQuestionBank(keepIds, { dryRun: true }), new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), 8000))])
    console.log(`${stale.length} stale doc(s) in Firestore would be deleted${stale.length ? `: ${stale.join(', ')}` : ''}.`)
  } catch (err) {
    console.log(`Could not list stale Firestore docs (${err.message}) - needs Application Default Credentials.`)
  }
  process.exit(0)
}
console.log(`Wrote ${await seedQuestionBank(BUNDLED_QUESTIONS)} docs.`)
const removed = await pruneQuestionBank(keepIds)
console.log(`Deleted ${removed.length} stale doc(s)${removed.length ? `: ${removed.join(', ')}` : ''}.`)
process.exit(0)
