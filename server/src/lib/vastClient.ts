import { config } from '../config.js';

/**
 * The few vast.ai REST calls the GPU relay needs (lib/gpuRelay.ts), the same
 * endpoints the official `vastai` CLI uses. The API key goes out as a Bearer
 * header and is never logged; errors carry the status and a short body only.
 */

const API = 'https://console.vast.ai/api/v0';

export class VastError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'VastError';
  }
}

/** One rentable offer, as /bundles/ returns it (only the fields we read). */
export interface VastOffer {
  id: number;
  machine_id: number;
  gpu_name: string;
  num_gpus: number;
  gpu_frac?: number;
  dph_total: number;
  /** USD per GB the host charges for traffic out of / into the box. */
  inet_up_cost?: number;
  inet_down_cost?: number;
  inet_up: number;
  inet_down: number;
  geolocation?: string | null;
  reliability2?: number;
  reliability?: number;
  cpu_cores_effective?: number;
  direct_port_count?: number;
  driver_version?: string;
  verification?: string;
  /** The host's address (offers carry it before renting). */
  public_ipaddr?: string | null;
  /** A volume can be made on this machine: its offer id, price (USD per GB per HOUR) and free GB. */
  avail_vol_ask_id?: number | null;
  avail_vol_dph?: number | null;
  avail_vol_size?: number | null;
}

export interface VastInstance {
  id: number;
  label?: string | null;
  actual_status?: string | null;
  intended_status?: string | null;
  cur_state?: string | null;
  status_msg?: string | null;
  public_ipaddr?: string | null;
  ports?: Record<string, Array<{ HostIp: string; HostPort: string }>> | null;
  gpu_name?: string;
  geolocation?: string | null;
  dph_total?: number;
  machine_id?: number;
  start_date?: number | null;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  if (!config.VAST_API_KEY) throw new VastError(0, 'VAST_API_KEY is not set');
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.VAST_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new VastError(res.status, `vast.ai ${method} ${path.split('?')[0]}: ${res.status} ${text.slice(0, 200)}`);
  try {
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    throw new VastError(res.status, `vast.ai ${method} ${path.split('?')[0]}: not JSON`);
  }
}

/** Search on-demand offers. `query` uses vast's filter syntax ({ field: { gte: 1 } }). */
export async function searchOffers(query: Record<string, unknown>): Promise<VastOffer[]> {
  const out = await call<{ offers?: VastOffer[] }>('POST', '/bundles/', query);
  return Array.isArray(out.offers) ? out.offers : [];
}

export interface CreateInstanceOptions {
  image: string;
  disk: number;
  label: string;
  /** Env vars, plus port mappings as `'-p 70000:70000/udp': '1'` keys. */
  env: Record<string, string>;
  onstart: string;
  /** e.g. 'ssh_direc ssh_proxy' (SSH for debugging; the onstart script still runs). */
  runtype: string;
  /**
   * A local volume mounted into the box: an existing one of ours (`attach`,
   * its volume id), or a new one made with the box (`create`, the machine's
   * volume offer id from the offer's avail_vol_ask_id).
   */
  volume?:
    | { attach: number; mountPath: string }
    | { create: number; sizeGb: number; name: string; mountPath: string };
}

/** Rent an offer. Returns the new instance id. */
export async function createInstance(offerId: number, o: CreateInstanceOptions): Promise<number> {
  const out = await call<{ success?: boolean; new_contract?: number; error?: string; msg?: string }>('PUT', `/asks/${offerId}/`, {
    client_id: 'me',
    image: o.image,
    env: o.env,
    disk: o.disk,
    label: o.label,
    onstart: o.onstart,
    runtype: o.runtype,
    // Fail at once when the offer was taken meanwhile, instead of queueing.
    cancel_unavail: true,
    ...(o.volume ? {
      volume_info: 'attach' in o.volume
        ? { create_new: false, volume_id: o.volume.attach, mount_path: o.volume.mountPath }
        : { create_new: true, volume_id: o.volume.create, size: o.volume.sizeGb, name: o.volume.name, mount_path: o.volume.mountPath },
    } : {}),
  });
  if (!out.success || typeof out.new_contract !== 'number') {
    throw new VastError(200, `vast.ai rent refused: ${String(out.error ?? out.msg ?? 'unknown').slice(0, 200)}`);
  }
  return out.new_contract;
}

/** One of OUR instances, or null when it does not exist (any more). */
export async function showInstance(id: number): Promise<VastInstance | null> {
  try {
    const out = await call<{ instances?: VastInstance | null }>('GET', `/instances/${id}/?owner=me`);
    return out.instances ?? null;
  } catch (err) {
    if (err instanceof VastError && err.status === 404) return null;
    throw err;
  }
}

export async function listInstances(): Promise<VastInstance[]> {
  const out = await call<{ instances?: VastInstance[] }>('GET', '/instances/?owner=me');
  return Array.isArray(out.instances) ? out.instances : [];
}

/** Destroy an instance. True when it is gone (also when it was gone already). */
export async function destroyInstance(id: number): Promise<boolean> {
  try {
    await call('DELETE', `/instances/${id}/`, {});
    return true;
  } catch (err) {
    if (err instanceof VastError && err.status === 404) return true;
    throw err;
  }
}

/** One of OUR volumes, as /volumes/ lists it (only the fields we read). */
export interface VastVolume {
  id: number;
  machine_id?: number;
  label?: string | null;
  name?: string | null;
  status?: string | null;
  disk_space?: number;
  /** When it was made (unix seconds). */
  start_date?: number | null;
  /** The instances using it. */
  instances?: unknown[] | null;
}

export async function listVolumes(): Promise<VastVolume[]> {
  const out = await call<{ volumes?: VastVolume[] }>('GET', '/volumes/');
  return Array.isArray(out.volumes) ? out.volumes : [];
}

/** Delete a volume (vast refuses while an instance uses it). True when it is gone. */
export async function deleteVolume(id: number): Promise<boolean> {
  try {
    await call('DELETE', `/volumes/?id=${encodeURIComponent(String(id))}`);
    return true;
  } catch (err) {
    if (err instanceof VastError && err.status === 404) return true;
    throw err;
  }
}
