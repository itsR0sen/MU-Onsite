import React from "react";
import BaseAuditTimeline from "../AuditTimeline.jsx";

/**
 * Results wrapper reusing the existing AuditTimeline component with EvaluationRun contracts.
 */
export default function AuditTimeline({ events = [], entityId = "Run", isMock = false }) {
  return <BaseAuditTimeline events={events} entityId={entityId} isMock={isMock} />;
}
