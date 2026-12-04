import React from "react";
import { GitBranch, Layers, Shield } from "lucide-react";

/**
 * Displays edge-path vs off-path services and active SLO/safety policy JSON.
 */
export default function ServicesTab({ services = [], sloConfig }) {
  const edgeServices = services.filter((s) => s.on_edge_path);
  const offPathServices = services.filter((s) => !s.on_edge_path);

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="card">
          <header className="card-header">
            <h2
              className="text-base font-semibold flex items-center gap-2"
              style={{ color: "var(--text-primary)" }}
            >
              <Layers className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
              Edge Request Path (Included in User-Visible SLI)
            </h2>
          </header>
          <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {edgeServices.map((s) => (
              <div key={s.name} className="px-4 py-3 text-sm flex items-center justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                      {s.name}
                    </span>
                    {s.measured_sli && (
                      <span className="badge sev3">SLI Measurement Boundary</span>
                    )}
                  </div>
                  <div className="mt-0.5" style={{ color: "var(--text-secondary)" }}>
                    {s.role}
                  </div>
                </div>
                <span className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  {s.team}
                </span>
              </div>
            ))}
          </div>
        </section>

        <section className="card">
          <header className="card-header">
            <h2
              className="text-base font-semibold flex items-center gap-2"
              style={{ color: "var(--text-primary)" }}
            >
              <GitBranch className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
              Off-Path Services (Internal Metrics Only)
            </h2>
          </header>
          <div className="divide-y" style={{ borderColor: "var(--border-subtle)" }}>
            {offPathServices.map((s) => (
              <div key={s.name} className="px-4 py-3 text-sm flex items-center justify-between gap-2">
                <div>
                  <div className="code-inline font-semibold" style={{ color: "var(--text-primary)" }}>
                    {s.name}
                  </div>
                  <div className="mt-0.5" style={{ color: "var(--text-secondary)" }}>
                    {s.role}
                  </div>
                </div>
                <span className="text-[13px] font-medium" style={{ color: "var(--text-secondary)" }}>
                  {s.team}
                </span>
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="card">
        <header className="card-header">
          <h3
            className="text-base font-semibold flex items-center gap-2"
            style={{ color: "var(--text-primary)" }}
          >
            <Shield className="h-4 w-4" style={{ color: "var(--accent)" }} aria-hidden="true" />
            Active SLO &amp; Policy Configuration
          </h3>
        </header>
        <div className="p-4">
          <pre
            className="rounded-lg border p-3.5 code-block overflow-x-auto"
            style={{
              backgroundColor: "var(--surface-inset)",
              borderColor: "var(--border)",
              color: "var(--text-primary)",
            }}
          >
            {JSON.stringify(sloConfig, null, 2)}
          </pre>
        </div>
      </section>
    </div>
  );
}
