// Loaded into the site's process by parity.sh, before anything else. A request to
// any outside address goes to the shim, which answers as YouTube might and keeps
// a list, so a run can check that the site asks YouTube's one address and nobody
// else. The site itself has no setting for this: its address is fixed.
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (["127.0.0.1", "localhost"].includes(url.hostname) || url.protocol === "data:") return real(input, init);
  return real(`http://127.0.0.1:54321/__outside/${encodeURIComponent(`${url.origin}${url.pathname}`)}${url.search}`, init);
};
