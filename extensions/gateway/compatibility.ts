import { VERSION as PI_HOST_VERSION } from "@earendil-works/pi-coding-agent";
import {
  GATEWAY_API_CONTRACT_VERSION,
  GATEWAY_API_PREFIX,
  GATEWAY_HOST_MAX_MAJOR,
  GATEWAY_HOST_MIN_VERSION,
  GATEWAY_PROVIDER_ID,
  GATEWAY_VERIFIED_HOST_VERSIONS,
} from "./contract.js";

export interface GatewayHostCompatibility {
  readonly supported: boolean;
  readonly hostVersion: string;
  readonly contractVersion: string;
  readonly message?: string;
}

export interface GatewayConnectorDescriptor {
  readonly hostVersion: string;
  readonly contractVersion: string;
  readonly apiPrefix: string;
  readonly providerId: string;
}

function parseSemver(value: unknown): readonly [number, number, number] | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!match) return undefined;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (!parts.every((part) => Number.isSafeInteger(part) && part >= 0)) return undefined;
  return parts;
}

function compareSemver(left: readonly [number, number, number], right: readonly [number, number, number]): number {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export function gatewayHostCompatibility(hostVersion: string = PI_HOST_VERSION): GatewayHostCompatibility {
  const parsed = parseSemver(hostVersion);
  const minimum = parseSemver(GATEWAY_HOST_MIN_VERSION)!;
  const verified = GATEWAY_VERIFIED_HOST_VERSIONS.join(", ");
  if (!parsed) {
    return {
      supported: false,
      hostVersion,
      contractVersion: GATEWAY_API_CONTRACT_VERSION,
      message: `Gateway connector cannot verify the PI host version. Supported: ${GATEWAY_HOST_MIN_VERSION} or newer in the ${GATEWAY_HOST_MAX_MAJOR}.x series (verified ${verified}). Repair: run install.sh (or install.ps1 on Windows) to restore the compatible PI version, then /reload. Direct providers remain available without the Gateway connector.`,
    };
  }
  const tooOld = compareSemver(parsed, minimum) < 0;
  const tooNew = parsed[0] !== GATEWAY_HOST_MAX_MAJOR;
  if (tooOld || tooNew) {
    return {
      supported: false,
      hostVersion,
      contractVersion: GATEWAY_API_CONTRACT_VERSION,
      message: `Gateway connector is incompatible with PI @earendil-works/pi-coding-agent ${hostVersion}; supported: ${GATEWAY_HOST_MIN_VERSION} or newer in the ${GATEWAY_HOST_MAX_MAJOR}.x series (verified ${verified}). Repair: run install.sh (or install.ps1 on Windows) to restore the compatible PI version, then /reload. Direct providers remain available without the Gateway connector.`,
    };
  }
  return { supported: true, hostVersion, contractVersion: GATEWAY_API_CONTRACT_VERSION };
}

export function gatewayConnectorDescriptor(hostVersion: string = PI_HOST_VERSION): GatewayConnectorDescriptor {
  return {
    hostVersion,
    contractVersion: GATEWAY_API_CONTRACT_VERSION,
    apiPrefix: GATEWAY_API_PREFIX,
    providerId: GATEWAY_PROVIDER_ID,
  };
}
