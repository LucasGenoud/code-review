import { expect, it } from "vitest";
import { citedPassages } from "./knowledge";

it("finds single and grouped passage citations once each", () => {
  const answer = "Refunds need approval [K12]. Limits [K14, K15] and [K15; K16]. Already linked [K9](#passage-9). Not a citation: K8s.";

  expect(citedPassages(answer)).toEqual([12, 14, 15, 16]);
});
