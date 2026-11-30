import type { DeviceView } from "@shared/devices";
import { SYSTEM_PACKAGE_HELLO } from "../connection/cardCompatibility";
import type { WorkDeviceVersion } from "../connection/connectionTypes";
import { listsChange } from "../connection/contractChanges";

/**
 * Whether the update order over its connection may meet a Linux system
 * package with no copy of its own to replace (`system-package-hello`): `true`
 * when its work said so in its hello, `"maybe"` when its Linux work is older
 * than that hello and could be either. Another user on this Mac runs this
 * Mac's own app, and one added by its address updates over Remote Login,
 * which installs the package itself.
 */
export function systemPackageOf(
  device: DeviceView,
  version: WorkDeviceVersion | undefined,
): DeviceView["systemPackage"] {
  if (!version || device.remoteLogin || (device.onThisMac && device.user)) return undefined;
  if (version.systemPackage) return true;
  if (device.system === "linux" && !listsChange(version.changes, SYSTEM_PACKAGE_HELLO))
    return "maybe";
  return undefined;
}

export function packageOnly(device: DeviceView, version: WorkDeviceVersion | undefined): boolean {
  return systemPackageOf(device, version) === true;
}
