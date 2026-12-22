const expectedVersion = process.argv[2];
if (!expectedVersion) throw new Error("Expected a deployed Git commit");

for (let attempt = 0; attempt < 6; attempt++) {
  try {
    const response = await fetch("https://apnw.gateway-service.app/health", {
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    const health = await response.json();
    if (response.ok && health.status === "ok" && health.environment === "production" && health.version === expectedVersion) {
      console.log("Production readiness and deployed version verified.");
      process.exit(0);
    }
  } catch {
    // Allow for propagation while the deployment becomes active.
  }
  if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5_000));
}
throw new Error("Production health did not confirm the expected version");
