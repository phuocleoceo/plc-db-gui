import { useUiStore } from "../stores/useUiStore";
import { api, type ErrorPayload, type SshHostKeyInfo } from "./bindings";

/** The unknown host key an error is about, or `null` for any other error. */
export function unknownHostKey(err: unknown): SshHostKeyInfo | null {
  const payload = err as Partial<ErrorPayload> | null;
  if (payload?.code !== "SSH_HOST_KEY_UNKNOWN" || !payload.detail) return null;
  try {
    return JSON.parse(payload.detail) as SshHostKeyInfo;
  } catch {
    return null;
  }
}

function askToTrust(key: SshHostKeyInfo): Promise<boolean> {
  return new Promise((resolve) => {
    useUiStore.getState().requestDangerConfirm({
      title: `Unknown SSH host ${key.host}:${key.port}`,
      description:
        "This is the first connection to this SSH host. Compare the fingerprint with the one " +
        "your administrator gave you before trusting it.",
      warnings: [
        {
          kind: "SSH_HOST_KEY",
          line: 0,
          reason: `The host identifies itself with this ${key.keyType} key:`,
          statementPreview: key.fingerprint,
          targetObject: null,
        },
      ],
      confirmLabel: "Trust and Connect",
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

/** Runs `connect`; for an SSH host seen for the first time, asks the user and tries again. */
export async function withHostKeyTrust<T>(connect: () => Promise<T>): Promise<T> {
  try {
    return await connect();
  } catch (err) {
    const key = unknownHostKey(err);
    if (!key || !(await askToTrust(key))) throw err;
    await api.trustSshHostKey(key);
    return connect();
  }
}
