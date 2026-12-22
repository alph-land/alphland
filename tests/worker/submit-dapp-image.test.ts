import { describe, expect, it } from "vitest";
import { checkSubmittedImage } from "../../src/worker/handlers";

// Real files written by Pillow (libwebp, libjpeg, libpng): a 4x3 image.
const WEBP_LOSSY =
  "UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoEAAMAAQAcJaACdLoB+AADsAD+73bX/mwK5rn3+//ftL3oB70A/0WAAAA=";
const WEBP_LOSSLESS = "UklGRh4AAABXRUJQVlA4TBEAAAAvA4AAAAdQniIXpf+BiOh/AAA=";
const JPEG =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAADAAQDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDkqKKK+JP3M//Z";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAE0lEQVR4nGM8YaPBAANMcBY6BwAsmAEyllOH6wAAAABJRU5ErkJggg==";

const bytes = (b64: string) => Buffer.from(b64, "base64");
/** Concatenates byte arrays (Buffer.concat's typings clash with this TS setup). */
const join = (...parts: ArrayLike<number>[]): Buffer =>
  Buffer.from(parts.flatMap((p) => Array.from(p)));
const dataUrl = (buf: Buffer, type = "image/webp") =>
  `data:${type};base64,${buf.toString("base64")}`;

/** A WebP with `extra` appended and its RIFF size fixed, so the container stays valid. */
function webpWith(extra: string): Buffer {
  const buf = join(bytes(WEBP_LOSSY), Buffer.from(extra, "latin1"));
  buf.writeUInt32LE(buf.length - 8, 4);
  return buf;
}

describe("checkSubmittedImage", () => {
  it("accepts real WebP, PNG and JPEG files", () => {
    for (const b64 of [WEBP_LOSSY, WEBP_LOSSLESS, PNG, JPEG]) {
      expect(checkSubmittedImage(dataUrl(bytes(b64)))).toBeNull();
    }
  });

  it("rejects HTML and SVG renamed to .webp (the #316 upload probe)", () => {
    for (const text of [
      "<html><script>alert(1)</script></html>",
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    ]) {
      expect(checkSubmittedImage(dataUrl(Buffer.from(text)))).toMatch(
        /complete WebP, PNG or JPEG/,
      );
    }
  });

  it("rejects markup appended after a real image", () => {
    for (const b64 of [PNG, JPEG]) {
      const buf = join(bytes(b64), Buffer.from("<script>alert(1)</script>"));
      expect(checkSubmittedImage(dataUrl(buf))).not.toBeNull();
    }
  });

  it("rejects a structurally valid image with script hidden inside", () => {
    expect(
      checkSubmittedImage(dataUrl(webpWith("<script>alert(1)</script>"))),
    ).toMatch(/embedded markup/);
    expect(
      checkSubmittedImage(dataUrl(webpWith("<svg onload=alert(1)>"))),
    ).toMatch(/embedded markup/);
    // JPEG with a script in a comment segment before the end marker.
    const jpeg = bytes(JPEG);
    const withComment = join(
      jpeg.subarray(0, jpeg.length - 2),
      Buffer.from("<script>x</script>", "latin1"),
      jpeg.subarray(jpeg.length - 2),
    );
    expect(checkSubmittedImage(dataUrl(withComment, "image/jpeg"))).toMatch(
      /embedded markup/,
    );
  });

  it("rejects truncated or inconsistent containers", () => {
    const webp = bytes(WEBP_LOSSY);
    expect(
      checkSubmittedImage(dataUrl(webp.subarray(0, webp.length - 4))),
    ).not.toBeNull();
    const png = bytes(PNG);
    expect(
      checkSubmittedImage(dataUrl(png.subarray(0, png.length - 1))),
    ).not.toBeNull();
  });

  it("rejects non-base64 and non-string input", () => {
    expect(checkSubmittedImage("data:image/webp;base64,@@@")).toMatch(/base64/);
    expect(checkSubmittedImage(42)).toMatch(/data URL/);
  });
});
