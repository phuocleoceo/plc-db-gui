import { expect, it, vi } from "vitest";
import { useUiStore } from "../stores/useUiStore";
import { api } from "./bindings";
import { withHostKeyTrust } from "./sshTrust";

const key = { host: "bastion", port: 22, keyType: "ssh-ed25519", fingerprint: "SHA256:x", publicKey: "k" };
const unknownHost = { code: "SSH_HOST_KEY_UNKNOWN", message: "unknown", detail: JSON.stringify(key) };

it("connects again only after the user trusts the key", async () => {
  const trust = vi.spyOn(api, "trustSshHostKey").mockResolvedValue();
  const connect = vi.fn().mockRejectedValueOnce(unknownHost).mockResolvedValue("session");
  const result = withHostKeyTrust(connect);
  await vi.waitFor(() => expect(useUiStore.getState().dangerConfirm).not.toBeNull());
  expect(trust).not.toHaveBeenCalled();
  useUiStore.getState().dangerConfirm?.onConfirm();
  await expect(result).resolves.toBe("session");
  expect(trust).toHaveBeenCalledWith(key);
});

it("fails without trusting when the user cancels", async () => {
  const trust = vi.spyOn(api, "trustSshHostKey").mockClear().mockResolvedValue();
  useUiStore.getState().closeDangerConfirm();
  const result = withHostKeyTrust(() => Promise.reject(unknownHost));
  const failed = expect(result).rejects.toBe(unknownHost);
  await vi.waitFor(() => expect(useUiStore.getState().dangerConfirm).not.toBeNull());
  useUiStore.getState().dangerConfirm?.onCancel?.();
  await failed;
  expect(trust).not.toHaveBeenCalled();
});

it("passes other errors through", async () => {
  await expect(withHostKeyTrust(() => Promise.reject("refused"))).rejects.toBe("refused");
});
