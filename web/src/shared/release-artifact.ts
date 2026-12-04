import {api} from './api';

export const RELEASE_ARTIFACT_MAX_BYTES = 64 * 1024 * 1024;

export async function uploadServiceArtifact(serviceID: string, releaseID: string, file: File) {
  if (!file.size || file.size > RELEASE_ARTIFACT_MAX_BYTES) throw Error('Invalid artifact size');
  if (!globalThis.crypto?.subtle) throw Error('Artifact upload requires HTTPS or localhost');
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  const digest = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return api(`/services/${encodeURIComponent(serviceID)}/releases/${encodeURIComponent(releaseID)}/artifact`, {
    method: 'PUT',
    body: file,
    headers: {'Content-Type': 'application/vnd.lightmoni.release+gzip', 'X-Artifact-Sha256': digest},
  });
}
