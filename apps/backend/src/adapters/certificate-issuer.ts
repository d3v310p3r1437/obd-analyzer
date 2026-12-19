import type { CertificateIssuerName } from "../config.js";
import type { CertificateIssuer, IssuedCertificate } from "../ports/devices.js";
import { ApiError } from "../shared/errors.js";

/**
 * Placeholder until the owner picks a CA (managed private CA, KMS-backed, or an offline root with an
 * online intermediate; docs/OWNER-ACTIONS.md). It signs nothing and stores nothing: every call fails with
 * `503 not_configured`, so no device can get a certificate by accident. Production refuses to start with
 * it (src/config.ts and src/app.ts). This repository never implements X.509 signing itself (CLAUDE.md
 * rule 5).
 */
export class NoneCertificateIssuer implements CertificateIssuer {
  readonly name = "none";
  readonly productionReady = false;

  async issue(): Promise<IssuedCertificate> {
    throw new ApiError(
      503,
      "not_configured",
      "no certificate authority is configured (DEVICE_CA_PROVIDER, docs/OWNER-ACTIONS.md)",
    );
  }

  async revoke(): Promise<void> {
    throw new ApiError(
      503,
      "not_configured",
      "no certificate authority is configured (DEVICE_CA_PROVIDER, docs/OWNER-ACTIONS.md)",
    );
  }
}

export function createCertificateIssuer(name: CertificateIssuerName): CertificateIssuer {
  switch (name) {
    case "none":
      return new NoneCertificateIssuer();
  }
}
