'use strict';

// signal-cli envelope shapes shared by the Mac tee and the VM router.
// Errors that mean the linked device is gone: re-link by QR, do not retry.
const AUTH_RE = /not registered|unregistered|authorization failed|\b401\b|invalid session|not linked|deviceNotFound|AuthorizationFailedException/i;

function envelopeOf(env) {
  return (env && env.envelope) || env || {};
}

function sentMessageOf(envelope) {
  return envelope.syncMessage && envelope.syncMessage.sentMessage;
}

function messageOf(env) {
  const e = envelopeOf(env);
  return e.dataMessage || sentMessageOf(e) || null;
}

function groupIdOf(message) {
  const group = message.groupInfo;
  return (group && (group.groupId || group.id)) || (message.groupV2 && message.groupV2.id) || null;
}

function timestampOf(env) {
  const e = envelopeOf(env);
  return e.timestamp || e.dataMessage?.timestamp || sentMessageOf(e)?.timestamp || null;
}

/** Sortable filename stem used by both hosts for shadow comparisons. */
function baseName(env) {
  const e = envelopeOf(env);
  const timestamp = timestampOf(e) || Date.now();
  const source = e.sourceNumber || e.sourceName || e.source || 'unknown';
  return (String(timestamp) + '-' + String(source)).replace(/[^\w.+-]/g, '_');
}

/**
 * Pull the routing facts we need out of a raw signal-cli envelope.
 * Handles BOTH shapes:
 *   - inbound posts from others:  envelope.dataMessage
 *   - the account owner's OWN posts, synced from his phone:
 *       envelope.syncMessage.sentMessage   (easy to miss — his worship /
 *       announcement posts arrive as syncMessage, not dataMessage)
 * `accountNumber` is the daemon's own Signal account (config.signalAccount),
 * needed to recognise Note-to-Self.
 * Returns { groupId, isNoteToSelf, hasContent }.
 */
function extractRoutingInfo(env, accountNumber) {
  const e = envelopeOf(env);
  const sent = sentMessageOf(e);
  const msg = e.dataMessage || sent || {};
  const groupId = groupIdOf(msg);

  // Content = a text body OR at least one attachment. Pure receipts,
  // typing indicators and reactions carry neither and are never teed.
  const body = msg.message || msg.body || '';
  const attachments = msg.attachments || [];
  const hasContent = !!String(body).trim() || (Array.isArray(attachments) && attachments.length > 0);

  // Note-to-Self: a SYNCED sent message with NO group whose destination is
  // our own account. signal-cli field names vary across versions, so probe
  // destination / destinationNumber / destinationUuid defensively, and fall
  // back to source===account for builds that omit destination entirely.
  let isNoteToSelf = false;
  if (!e.dataMessage && sent && !groupId && accountNumber != null) {
    const account = String(accountNumber);
    const destinations = [sent.destination, sent.destinationNumber, sent.destinationUuid].filter(Boolean);
    if (destinations.length) {
      isNoteToSelf = destinations.some(destination => String(destination) === account);
    } else {
      const source = e.sourceNumber || e.sourceUuid || e.source;
      isNoteToSelf = !!source && String(source) === account;
    }
  }

  return { groupId: groupId, isNoteToSelf: isNoteToSelf, hasContent: hasContent };
}

module.exports = { AUTH_RE, envelopeOf, messageOf, groupIdOf, timestampOf, baseName, extractRoutingInfo };
