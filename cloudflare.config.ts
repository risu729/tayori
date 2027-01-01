import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
import { compatibilityDate } from "./worker-runtime.ts";

export default defineConfig({
  worker: {
    name: "tayori",
    entrypoint,
    compatibilityDate,
    exports: {
      Relay: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      // The SHA-256 of the pushkey in nebus that authenticates /in/matrix. The pushkey is
      // 64 random characters, so its hash may be public (docs/design.md).
      SOURCE_MATRIX_PUSHKEY_SHA256: bindings.text(
        "15835720f8f63c06fc05470556b1262447547ebb191fc7a01e6930e280d2f810",
      ),
      RELAY: bindings.durableObject({ worker: "tayori", exportName: "Relay" }),
    },
    // Always set this: without a route or domain in this file, cf turns workers.dev
    // on by default (getSubdomainValues). risu729/infra manages the hostname.
    workersDev: false,
    // Set explicitly: for an unset value cf sends no preview setting at deploy
    // (getSubdomainValues) and leaves it to the API.
    previewUrls: false,
    observability: {
      enabled: true,
      // Set explicitly: cf omits an unset rate, and its default is set by the API.
      headSamplingRate: 1,
    },
  },
});
