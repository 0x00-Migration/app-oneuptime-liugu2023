export type ServiceName =
  | "postgres"
  | "redis"
  | "clickhouse"
  | "app"
  | "probe"
  | "testEndpoint";

export type ManagedServiceName = Exclude<ServiceName, "testEndpoint">;

export type ServiceState = "pending" | "starting" | "ready" | "error" | "stopped";

export interface Secrets {
  oneuptimeSecret: string;
  encryptionSecret: string;
  pgPassword: string;
  redisPassword: string;
  chPassword: string;
  registerProbeKey: string;
  probeKey: string;
  testEndpointPort?: number;
}

export interface Ports {
  pg: number;
  redis: number;
  chHttp: number;
  chNative: number;
  chKeeper: number;
  chRaft: number;
  chInterserver: number;
  app: number;
  probe: number;
  testEndpoint: number;
}

export interface IpcEndpoints {
  postgresSocketDir: string | null;
  redisSocketPath: string | null;
}

export interface BundleManifest {
  buildId: string;
  archives: Record<string, { sha256: string; size: number }>;
}

export interface RuntimePaths {
  runtimeDir: string;
  nodeBin: string;
  pgDir: string;
  redisDir: string;
  clickhouseBin: string;
  oneuptimeDir: string;
}

export interface StackState {
  phase: string;
  ready: boolean;
  error: string | null;
  services: Record<ManagedServiceName, ServiceState>;
  ports: Ports | null;
  ipc: IpcEndpoints;
  logs: string[];
  appTargetPort: number | null;
  testEndpointPort: number | null;
  runtimeNodeBin: string | null;
  runtimeOneuptimeDir: string | null;
}

export interface JsonApiResponse {
  status: number;
  json: Record<string, unknown> | Array<Record<string, unknown>> | null;
  text: string;
}

export interface ReportMonitorItem {
  _id?: string;
  name?: string;
  monitorType?: string;
  currentMonitorStatus?: { name?: string; isOperationalState?: boolean };
}

export interface ReportIncidentItem {
  _id?: string;
  title?: string;
  createdAt?: string;
  currentIncidentState?: { name?: string; isResolvedState?: boolean };
}

export interface ReportStatusPageItem {
  _id?: string;
  name?: string;
  isPublicStatusPage?: boolean;
}

export interface ReportProjectEntry {
  id: string;
  name: string;
  monitors: ReportMonitorItem[];
  incidents: ReportIncidentItem[];
  statusPages: ReportStatusPageItem[];
}
