import { expect, it } from 'vitest';
import { proposalSession } from '../src/orchestration/proposal-session.js';

for (const protocol of ['codex_app_server','antigravity_acp'] as const) {
  it('R08/B09: '+protocol+' is fresh, one-shot and stops on lost confinement, cancellation or tool requests', () => {
    for (const fault of ['none','tool','cancel','lost','unconfirmed','model']) {
      const control = new AbortController();
      const s = proposalSession(protocol,'test-id',control.signal);
      const codex = protocol === 'codex_app_server';
      expect(s.open()).toMatchObject(codex ? {method:'thread/start',params:{sandbox:'read-only',ephemeral:true}} :
        {method:'session/new',params:{mcpServers:[],cwd:'/tmp'}});
      s.bind('fresh');
      if (fault === 'model') {
        expect(() => s.dispatch('other','synthetic')).toThrow();
        continue;
      }
      const request = s.dispatch('test-id','synthetic');
      expect(request).toMatchObject(codex ? {method:'turn/start',params:{sandboxPolicy:{type:'readOnly',networkAccess:false}}} :
        {method:'session/prompt'});
      if (fault === 'tool') expect(s.unexpectedRequest).toThrow();
      if (fault === 'cancel') control.abort();
      const stop = () => s.finish('fresh',fault !== 'lost',fault !== 'unconfirmed');
      if (fault === 'none') stop(); else expect(stop).toThrow();
      expect(s.state).toBe(fault === 'none' ? 'stopped' : 'recovery_required');
      expect(() => s.dispatch('test-id','retry')).toThrow();
    }
  });
}
