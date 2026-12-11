export default {
  async fetch() {
    const res = await fetch("https://pq.cloudflareresearch.com/cdn-cgi/trace", {
      cache: "no-store",
    });
    return new Response(await res.text(), { status: res.ok ? 200 : 502 });
  },
};
