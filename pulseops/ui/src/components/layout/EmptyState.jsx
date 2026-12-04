import React from "react";
import { Inbox } from "lucide-react";

/**
 * Calm operational empty state providing clear direction without decorative fluff.
 */
export default function EmptyState({ icon: Icon = Inbox, title, description, action = null }) {
  return (
    <div
      className="rounded-xl border px-6 py-8 text-center flex flex-col items-center justify-center gap-2.5"
      style={{
        backgroundColor: "var(--surface)",
        borderColor: "var(--border)",
      }}
    >
      <div
        className="h-10 w-10 rounded-full flex items-center justify-center"
        style={{
          backgroundColor: "var(--surface-raised)",
          border: "1px solid var(--border)",
          color: "var(--text-secondary)",
        }}
      >
        <Icon className="h-5 w-5" aria-hidden="true" />
      </div>
      <h3 className="text-[15px] font-semibold" style={{ color: "var(--text-primary)" }}>
        {title}
      </h3>
      {description && (
        <p className="text-[13px] max-w-md" style={{ color: "var(--text-secondary)" }}>
          {description}
        </p>
      )}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
