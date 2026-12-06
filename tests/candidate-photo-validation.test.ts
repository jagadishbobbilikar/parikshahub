import {
  InvalidCandidatePhotoError,
  validateCandidatePhoto,
} from "../apps/candidate-service/src/services/candidate-photo-validation";

describe("candidate photo validation", () => {
  it("accepts supported PNG and JPEG signatures with matching content types", () => {
    expect(() =>
      validateCandidatePhoto(
        "image/png",
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).not.toThrow();
    expect(() =>
      validateCandidatePhoto("image/jpeg", Buffer.from([0xff, 0xd8, 0xff]))
    ).not.toThrow();
  });

  it("rejects mismatched, empty, and oversized photos", () => {
    expect(() =>
      validateCandidatePhoto("image/png", Buffer.from([0xff, 0xd8, 0xff]))
    ).toThrow(InvalidCandidatePhotoError);
    expect(() =>
      validateCandidatePhoto("image/jpeg", Buffer.alloc(0))
    ).toThrow(InvalidCandidatePhotoError);
    expect(() =>
      validateCandidatePhoto("image/png", Buffer.alloc(5 * 1024 * 1024 + 1))
    ).toThrow(InvalidCandidatePhotoError);
  });
});
