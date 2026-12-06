import { requireScenario10Admin } from "../apps/candidate-service/src/middleware/scenario10-admin.middleware";

const makeResponse = () => {
  const response = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return response as unknown as import("express").Response & {
    status: jest.Mock;
    json: jest.Mock;
  };
};

describe("Scenario 10 administrator access", () => {
  const originalToken = process.env.SCENARIO10_ADMIN_TOKEN;

  afterEach(() => {
    if (originalToken === undefined) {
      delete process.env.SCENARIO10_ADMIN_TOKEN;
    } else {
      process.env.SCENARIO10_ADMIN_TOKEN = originalToken;
    }
  });

  it("fails closed when no administrator token is configured", () => {
    delete process.env.SCENARIO10_ADMIN_TOKEN;
    const response = makeResponse();
    const next = jest.fn();

    requireScenario10Admin(
      { header: jest.fn().mockReturnValue("Bearer token") } as never,
      response,
      next
    );

    expect(response.status).toHaveBeenCalledWith(503);
    expect(next).not.toHaveBeenCalled();
  });

  it("accepts only the configured bearer token", () => {
    process.env.SCENARIO10_ADMIN_TOKEN = "scenario10-test-token";
    const response = makeResponse();
    const next = jest.fn();

    requireScenario10Admin(
      {
        header: jest.fn().mockReturnValue("Bearer scenario10-test-token"),
      } as never,
      response,
      next
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(response.status).not.toHaveBeenCalled();
  });
});
