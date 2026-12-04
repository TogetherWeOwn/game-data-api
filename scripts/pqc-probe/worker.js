// Returns Cloudflare's trace as seen by a Worker subrequest, so the `kex=` line
// shows the key exchange Workers fetch() negotiates on the way out.
export default {
  async fetch() {
    const res = await fetch("https://pq.cloudflareresearch.com/cdn-cgi/trace", { cache: "no-store" });
    return new Response(await res.text(), { status: res.ok ? 200 : 502 });
  },
};
