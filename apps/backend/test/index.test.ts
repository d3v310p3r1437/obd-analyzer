import { describe, expect, it } from "vitest";
import { Api, PACKAGE_NAME, createServices, loadConfig } from "../src/index.js";
import { TEST_SECRET } from "./helpers.js";

describe("@obda/backend", () => {
  it("exports its package name and a framework-free public API", () => {
    expect(PACKAGE_NAME).toBe("@obda/backend");
    const services = createServices(loadConfig({ NODE_ENV: "test", SERVER_SECRET: TEST_SECRET }));
    expect(new Api(services)).toBeInstanceOf(Api);
    expect(services.sms.productionReady).toBe(false);
  });
});
