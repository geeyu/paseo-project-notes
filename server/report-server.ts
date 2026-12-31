/**
 * Read-only LAN report server. The display host stays one concrete IPv4 address (never 0.0.0.0/::); the hub listens on
 * every interface so physical LAN, loopback and virtual overlays all reach it, except an explicit --local loopback run.
 * It serves only a share's static export folder under /s/<shareId>/, answers GET/HEAD only and sends no-store/nosniff.
 */

export {
  assertBindHost,
  clearReportServerState,
  DEFAULT_REPORT_PORT,
  desiredHubBindHost,
  findFreeReportPort,
  listShareHostCandidates,
  readReportServerState,
  readShareConfig,
  REPORT_PORT_MAX,
  reportServerStateFile,
  reportServerStateSchema,
  selectReportHost,
  shareConfigFile,
  writeReportServerState,
  writeShareConfig,
  type HostSelectionOptions,
  type ReportServerState,
} from "./report-server/config";

export {
  createReportHubServer,
  createReportServer,
  type ReportHubServerHandle,
  type ReportHubServerOptions,
  type ReportServerHandle,
  type ReportServerOptions,
} from "./report-server/routes";

export {
  ensureHubServer,
  HUB_BUILD_HASH_ENV,
  HUB_LOCK_FILE,
  rebindHubForConfig,
  resolveHubBuildHash,
  resolveHubNodeRuntime,
  stopHubProcess,
  tcpAlive,
  verifyReportServer,
  withHubLock,
  type EnsureHubOptions,
  type HubStatus,
  type RebindHubOptions,
} from "./report-server/hub-process";
