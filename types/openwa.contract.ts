import type {
  AdReferral,
  ChatKind,
  ChatSummary,
  IncomingMessage,
  PluginIngressRoute,
  PluginManifest,
  PluginMappingsCapability,
  PluginNetRequestInit,
} from './openwa';

type Assert<T extends true> = T;
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;

type VersionFloor = Assert<Equal<PluginManifest['minOpenWAVersion'], string | null | undefined>>;
type Poll = Assert<Equal<IncomingMessage['poll'], {
  name: string;
  options: string[];
  allowMultipleAnswers: boolean;
} | undefined>>;
type LastMessageType = Assert<Equal<ChatSummary['lastMessageType'], string | undefined>>;
type ChatPhone = Assert<Equal<ChatSummary['phone'], string | undefined>>;
type SummaryKind = Assert<Equal<ChatSummary['kind'], ChatKind | undefined>>;
type DedupBodyMismatchAsNew = Assert<Equal<PluginIngressRoute['dedupBodyMismatchAsNew'], boolean | undefined>>;
type IsForwarded = Assert<Equal<IncomingMessage['isForwarded'], boolean | undefined>>;
type ForwardingScore = Assert<Equal<IncomingMessage['forwardingScore'], number | undefined>>;
type NetRequestSessionId = Assert<Equal<PluginNetRequestInit['sessionId'], string | undefined>>;
type Album = Assert<Equal<IncomingMessage['album'], { id: string; index?: number } | undefined>>;
type HdCopyOf = Assert<Equal<IncomingMessage['hdCopyOf'], string | undefined>>;
type AdReferralField = Assert<Equal<IncomingMessage['adReferral'], AdReferral | undefined>>;
type MappingsUpsert = Assert<Equal<ReturnType<PluginMappingsCapability['upsert']>, Promise<void>>>;
