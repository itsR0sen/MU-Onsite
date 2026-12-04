import React from "react";
import { GitBranch, Layers, Shield } from "lucide-react";

// Displays edge-path vs off-path services and active SLO/safety policy JSON
export default function ServicesTab({ services, sloConfig }) {
  const edgeServices = (services || []).filter((s) => s.on_edge_path);
  const offPathServices = (services || []).filter((s) => !s.on_edge_path);

  return (
    <div className="space-y-4">
      {/* Two-column service topology boundary */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <section className="card">
          <header className="card-header">
            <h2 className="text-base font-semibold text-brand-800 flex items-center gap-2">
              <Layers className="h-4 w-4 text-brand-700" />
              Edge Request Path (Included in User-Visible SLI)
            </h2>
          </header>
          <div className="divide-y divide-brand-100 bg-white">
            {edgeServices.map((s) => (
              <div key={s.name} className="px-4 py-3 text-sm flex items-center justify-between gap-2">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="code-inline font-semibold text-[#0B2540]">{s.name}</span>
                    {s.measured_sli && (
                      <span className="badge sev3">SLI Measurement Boundary</span>
                    )}
                  </div>
                  <div className="text-[#334155] mt-0.5">{s.role}</div>
                </div>
                <span className="text-[13px] font-medium text-[#334155]">{s.team}</span>
              </div>
            ))}
          </div>
        </section>

        <section className="card">
          <header className="card-header">
            <h2 className="text-base font-semibold text-brand-800 flex items-center gap-2">
              <GitBranch className="h-4 w-4 text-brand-700" />
              Off-Path Services (Internal Metrics Only)
            </h2>
          </header>
          <div className="divide-y divide-brand-100 bg-white">
            {offPathServices.map((s) => (
              <div key={s.name} className="px-4 py-3 text-sm flex items-center justify-between gap-2">
                <div>
                  <div className="code-inline font-semibold text-[#0B2540]">{s.name}</div>
                  <div className="text-[#334155] mt-0.5">{s.role}</div>
                </div>
                <span className="text-[13px] font-medium text-[#334155]">{s.team}</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      {/* Active SLO & Safety policy snapshot */}
      <section className="card">
        <header className="card-header">
          <h3 className="text-base font-semibold text-brand-800 flex items-center gap-2">
            <Shield className="h-4 w-4 text-brand-700" />
            Active SLO &amp; Policy Configuration
          </h3>
        </header>
        <div className="p-4">
          <pre className="rounded-lg border border-brand-200 bg-brand-50 p-3.5 code-block text-[#0B2540] overflow-x-auto">
            {JSON.stringify(sloConfig, null, 2)}
          </pre>
        </div>
      </section>
    </div>
  );
}
