import test from "node:test";
import assert from "node:assert/strict";
import { addUntilReady, repositoryFrom, type AddProjectReply } from "../apps/mobile/src/features/projects/addProject.ts";

test("the phone reads a repository from a name or any GitHub link, and rejects anything else", () => {
  for (const text of ["example/product", " https://github.com/example/product/ ", "github.com/example/product.git", "git@github.com:example/product.git", "https://github.com/example/product?tab=readme"])
    assert.equal(repositoryFrom(text), "example/product", text);
  for (const text of ["", "product", "https://gitlab.example/example/product", "example/product/issues", "-bad/product"])
    assert.equal(repositoryFrom(text), undefined, text);
});

test("the phone repeats the request until the host has added the project, and stops when the screen closes", async () => {
  const ready: AddProjectReply = { state: "ready", created: true, id: "product", name: "product", repository: "example/product", baseBranch: "main" };
  let posts = 0;
  const post = async (): Promise<AddProjectReply> => ++posts < 3 ? { state: "adding", repository: "example/product" } : ready;
  assert.equal(await addUntilReady(post, { wait: async () => {}, active: () => true }), ready);
  assert.equal(posts, 3);
  let open = true;
  assert.equal(await addUntilReady(async () => ({ state: "adding", repository: "example/product" }), { wait: async () => { open = false; }, active: () => open }), undefined);
});
