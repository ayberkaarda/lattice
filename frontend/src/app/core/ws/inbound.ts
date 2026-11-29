import type {
  ErrorMessage,
  HelloMessage,
  OpAckMessage,
  OpBroadcastMessage,
  OpRejectMessage,
  PongMessage,
  PresenceBroadcastMessage,
  PresenceSnapshotMessage,
} from './generated/messages';
import {
  type Validator,
  validateErrorMessage,
  validateHelloMessage,
  validateOpAckMessage,
  validateOpBroadcastMessage,
  validateOpRejectMessage,
  validatePongMessage,
  validatePresenceBroadcastMessage,
  validatePresenceSnapshotMessage,
} from './generated/validators';

/** Every message the server sends on a map socket, discriminated by `type`. */
export type MapSocketMessage =
  | HelloMessage
  | OpAckMessage
  | OpRejectMessage
  | OpBroadcastMessage
  | PresenceSnapshotMessage
  | PresenceBroadcastMessage
  | PongMessage
  | ErrorMessage;

export type MapSocketMessageType = MapSocketMessage['type'];

type Validators = {
  readonly [T in MapSocketMessageType]: Validator<Extract<MapSocketMessage, { type: T }>>;
};

const VALIDATORS: Validators = {
  hello: validateHelloMessage,
  'op.ack': validateOpAckMessage,
  'op.reject': validateOpRejectMessage,
  'op.broadcast': validateOpBroadcastMessage,
  'presence.snapshot': validatePresenceSnapshotMessage,
  'presence.update': validatePresenceBroadcastMessage,
  pong: validatePongMessage,
  error: validateErrorMessage,
};

function isKnownType(type: unknown): type is MapSocketMessageType {
  return typeof type === 'string' && Object.hasOwn(VALIDATORS, type);
}

/** A frame that passed validation, or why it was dropped (never includes frame content). */
export type InboundResult =
  | { readonly ok: true; readonly message: MapSocketMessage }
  | { readonly ok: false; readonly problem: string };

/**
 * Parses and validates one text frame with the generated standalone validators. Invalid frames
 * are reported, not thrown, so one bad frame never takes the connection down.
 */
export function parseInbound(data: unknown): InboundResult {
  if (typeof data !== 'string') {
    return { ok: false, problem: 'non-text frame' };
  }
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return { ok: false, problem: 'frame is not JSON' };
  }
  const type: unknown =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Readonly<Record<string, unknown>>)['type']
      : undefined;
  if (!isKnownType(type)) {
    return { ok: false, problem: 'unknown message type' };
  }
  const validate: Validator<MapSocketMessage> = VALIDATORS[type];
  if (!validate(value)) {
    const first = validate.errors?.[0];
    const where = first === undefined ? '' : ` at "${first.instancePath}" (${first.keyword})`;
    return { ok: false, problem: `invalid ${type} message${where}` };
  }
  return { ok: true, message: value };
}
