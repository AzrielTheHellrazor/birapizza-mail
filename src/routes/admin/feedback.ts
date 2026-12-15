import { Hono } from 'hono'
import type { Db } from '../../db/client.js'
import { ApiError } from '../../lib/errors.js'
import { handleComplaint, parseComplaint } from '../../outbound/feedback.js'

/**
 * `POST /admin/feedback`: feed a complaint report (ARF, `message/rfc822`) by hand or from a
 * mailbox poller, e.g. reports that still arrive at Stalwart before the MX cutover.
 */
export function adminFeedbackRoutes(db: Db) {
  return new Hono().post('/', async (c) => {
    const raw = Buffer.from(await c.req.arrayBuffer())
    if (raw.length === 0) throw new ApiError(400, 'validation_error', 'Send the report as the body')
    const complaint = await parseComplaint(raw)
    if (!complaint) throw new ApiError(422, 'not_a_feedback_report', 'Not an ARF report')
    const result = await handleComplaint(db, complaint)
    return c.json({ complaint: { feedback_type: complaint.feedbackType }, ...result })
  })
}
