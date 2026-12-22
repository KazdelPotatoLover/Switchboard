import { acpProposalRequests } from '../adapter/antigravity.js';
import { codexProposalRequests } from '../adapter/codex-orchestration.js';

/** One-shot proposal protocol for offline rehearsal. No spawn, sockets, or account handling.
 * A transport must identify the model independently and prove descendant shutdown. */
export function proposalSession(protocol:'codex_app_server'|'antigravity_acp', model:string, signal:AbortSignal) {
  const requests = protocol === 'codex_app_server' ? codexProposalRequests(model) : acpProposalRequests(model);
  let phase:'new'|'opening'|'bound'|'sent'|'stopped'|'recovery_required' = 'new';
  let sessionId = '';
  function reject():never {
    phase = 'recovery_required';
    throw new Error('proposal_session_rejected');
  }
  function check(expected:typeof phase) {
    if (signal.aborted || phase !== expected) reject();
  }
  return {
    open() {
      check('new');
      phase = 'opening';
      return requests.open;
    },
    bind(id:string) {
      check('opening');
      if (!id || id.length > 256) reject();
      sessionId = id;
      phase = 'bound';
      return 'select' in requests ? requests.select(id) : undefined;
    },
    dispatch(actualModel:string, material:string) {
      check('bound');
      if (!model || actualModel !== model) reject();
      phase = 'sent';
      return requests.prompt(sessionId,material);
    },
    // No client-initiated method (including permission or tool use) is allowed.
    unexpectedRequest:reject,
    finish(id:string, boundaryContinuous:boolean, stopped:boolean) {
      check('sent');
      if (sessionId !== id || !boundaryContinuous || !stopped) reject();
      phase = 'stopped';
    },
    get state() { return signal.aborted ? 'recovery_required' : phase; },
  };
}
