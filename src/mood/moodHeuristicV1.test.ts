import { expect, it } from "vitest"
import { analyzeMoodV1 } from "./moodHeuristicV1"

it("falls back to Chill when expression signals are absent or only supporting cues are present", () => {
  expect(analyzeMoodV1({})).toMatchObject({ mood: "chill", scores: { happy: 0, melancholic: 0 } })
  const support = analyzeMoodV1({ eyeSquint: 0.32, browInnerUp: 0.1, browDown: 1 })
  expect(support).toMatchObject({
    mood: "chill",
    scores: { happy: 0.15, melancholic: 0 },
    evidence: { browInnerUpRamp: 0 },
  })
})

it("uses inner brow support only once frown evidence is above its neutral bound", () => {
  expect(analyzeMoodV1({ mouthFrown: 0.0035, browInnerUp: 0.1 }).evidence.browInnerUpRamp).toBe(0)
  expect(analyzeMoodV1({ mouthFrown: 0.005, browInnerUp: 0.1 }).mood).toBe("melancholic")
  expect(analyzeMoodV1({ mouthFrown: 0.005 }).mood).toBe("chill")
})

it("selects Happy and Melancholic on opposite sides of their respective decision boundaries", () => {
  expect(analyzeMoodV1({ mouthSmile: 0.02176 }).mood).toBe("chill")
  expect(analyzeMoodV1({ mouthSmile: 0.02177 }).mood).toBe("happy")
  expect(analyzeMoodV1({ mouthFrown: 0.00514 }).mood).toBe("chill")
  expect(analyzeMoodV1({ mouthFrown: 0.00515 }).mood).toBe("melancholic")
})

it("falls back to Chill when both moods have equally strong evidence", () => {
  expect(analyzeMoodV1({ mouthSmile: 0.03, mouthFrown: 0.007 })).toMatchObject({
    mood: "chill",
    scores: { happy: 0.85, melancholic: 0.85 },
  })
  expect(analyzeMoodV1({ mouthSmile: 0.03, mouthFrown: 0.007, eyeSquint: 0.32 }).mood).toBe("happy")
  expect(analyzeMoodV1({ mouthSmile: 0.03, mouthFrown: 0.007, browInnerUp: 0.1 }).mood).toBe(
    "melancholic",
  )
})
