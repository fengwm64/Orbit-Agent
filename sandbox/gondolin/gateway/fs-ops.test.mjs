import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fsAccess, fsGlob, fsMkdir, fsRead, fsReaddir, fsSearch, fsStat, fsWrite } from "./fs-ops.mjs";

test("workspace operations reject symbolic links in parents and leaves", async t => {
  const fixture = await fs.mkdtemp(path.join(tmpdir(), "orbit-fs-"));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, "workspace");
  const gateway = { workspaceDir: () => root };
  const session = { id: "fixture" };
  await fs.mkdir(root);
  const outside = path.join(fixture, "sample.txt");
  await fs.writeFile(outside, "fixture");
  await fs.symlink(outside, path.join(root, "linked.txt"));
  await fs.symlink(fixture, path.join(root, "linked-dir"));
  for (const name of ["linked-dir/sample.txt", "linked.txt"]) {
    for (const op of [fsStat, fsRead, fsAccess, fsSearch]) {
      await assert.rejects(op(gateway, session, { path: name, pattern: "fixture" }), { code: "invalid_path" });
    }
    await assert.rejects(fsWrite(gateway, session, name, () => assert.fail()), { code: "invalid_path" });
  }
  await assert.rejects(fsMkdir(gateway, session, { path: "linked-dir/subdir" }), { code: "invalid_path" });
  await assert.rejects(fsReaddir(gateway, session, { path: "linked-dir" }), { code: "invalid_path" });
  assert.deepEqual((await fsSearch(gateway, session, { pattern: "fixture" })).matches, []);
  await fsWrite(gateway, session, "real/sub/file", async target => {
    await fs.writeFile(target, "fixture", { flag: "wx" });
    return 7;
  });
  assert.deepEqual(await fsAccess(gateway, session, { path: "/workspace/real/sub/file", mode: "read" }), { ok: true });
  assert.equal((await fsRead(gateway, session, { path: "real/sub/file" })).raw.toString(), "fixture");
  assert.deepEqual((await fsGlob(gateway, session, { pattern: "**/file" })).matches, ["real/sub/file"]);
  assert.equal((await fsSearch(gateway, session, { path: "real", pattern: "fixture" })).matches[0].file, "sub/file");
});

test("an upload commits relative to the directory opened before receiving its body", async t => {
  const fixture = await fs.mkdtemp(path.join(tmpdir(), "orbit-upload-"));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const root = path.join(fixture, "workspace");
  const parent = path.join(root, "uploads");
  const moved = path.join(root, "moved");
  await fs.mkdir(parent, { recursive: true });
  await fsWrite({ workspaceDir: () => root }, { id: "fixture" }, "uploads/sample", async target => {
    await fs.writeFile(target, "data", { flag: "wx" });
    await fs.rename(parent, moved);
    await fs.mkdir(parent);
    return 4;
  });
  assert.equal(await fs.readFile(path.join(moved, "sample"), "utf8"), "data");
  assert.deepEqual(await fs.readdir(parent), []);
});
