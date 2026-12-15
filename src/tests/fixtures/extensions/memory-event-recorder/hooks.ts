import type { SwarmExtension } from "swarm-extension";

const extension: SwarmExtension = (api) => {
  api.on("post.memory.changed", async (event, ctx) => {
    // Only a purge has no `memory`: narrowing on `action` is how an author tells them apart.
    if (event.action !== "purged") return;
    await ctx.state.incr("purged");
    await ctx.state.set("lastPurged", { changeId: event.changeId, ids: event.memoryIds.length });
  });
  api.on("post.memory.rated", async (event, ctx) => {
    // Set before incr: a test that sees the count also sees this event.
    await ctx.state.set("lastRated", event);
    await ctx.state.incr("rated");
  });
};

export default extension;
