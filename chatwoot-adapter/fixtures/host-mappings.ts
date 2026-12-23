import type { PluginMappingsCapability } from '../../types/openwa';

type Row = { sessionId: string; chatId: string; instanceId: string; id: string };

/**
 * The gateway's own mapping table: a conversation of an instance has one chat, and only the row of a session that was
 * deleted (`deleted`) gives way. `rows` is the table itself, for a test that needs it lost or filled.
 */
export function hostMappings(deleted: string[] = [], rows: Row[] = []): PluginMappingsCapability {
  const same = (r: Row, k: Omit<Row, 'id'>) => r.sessionId === k.sessionId && r.chatId === k.chatId && r.instanceId === k.instanceId;
  return {
    upsert: async (key, id) => {
      const holder = rows.find(r => r.instanceId === key.instanceId && r.id === id && !same(r, key));
      if (holder && !deleted.includes(holder.sessionId)) {
        throw new Error(
          `conversation mapping conflict: providerConversationId "${id}" is already bound to a different chat for plugin "chatwoot-adapter" instance "${key.instanceId}"`,
        );
      }
      const kept = rows.filter(r => r !== holder && !same(r, key));
      rows.splice(0, rows.length, ...kept, { sessionId: key.sessionId, chatId: key.chatId, instanceId: key.instanceId, id });
    },
    get: async key => {
      const row = rows.find(r => same(r, key));
      return row ? { providerConversationId: row.id, handoverState: 'bot' } : null;
    },
    getByProvider: async (instanceId, id) => {
      const row = rows.find(r => r.instanceId === instanceId && r.id === id);
      return row ? { sessionId: row.sessionId, chatId: row.chatId, handoverState: 'bot' } : null;
    },
  };
}
