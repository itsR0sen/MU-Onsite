"""
OpenTelemetry SDK Adapter Bridge (R13).

Lives strictly in `adapters/` so `domain/` never imports OpenTelemetry SDKs.
When `opentelemetry-api` + `opentelemetry-sdk` (and optionally OTLP exporter)
are installed, forwards every completed PlatformSpan into a real OTel Tracer;
otherwise runs cleanly as a no-op bridge while PlatformTelemetryRecorder
retains all structured OTel spans and Prometheus metrics.
"""
from __future__ import annotations

import os
from typing import Callable, Optional

from chabagan.domain.platform_observability import PlatformSpan

try:
    from opentelemetry import trace
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor, ConsoleSpanExporter

    HAS_OTEL_SDK = True
except ImportError:
    HAS_OTEL_SDK = False


def build_otel_span_sink(
    *,
    service_name: str = "cha-bagan-ops-ai",
    instance_id: str = "api-1",
    otlp_endpoint: Optional[str] = None,
) -> Optional[Callable[[PlatformSpan], None]]:
    """Return an OTel SDK span forwarding callback when OpenTelemetry is installed."""
    if not HAS_OTEL_SDK:
        return None

    endpoint = otlp_endpoint or os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
    resource = Resource.create(
        {
            "service.name": service_name,
            "service.instance.id": instance_id,
            "deployment.environment": os.getenv("CHABAGAN_ENV", "local"),
        }
    )
    provider = TracerProvider(resource=resource)
    if endpoint:
        try:
            from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

            provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=endpoint)))
        except ImportError:
            provider.add_span_processor(BatchSpanProcessor(ConsoleSpanExporter()))
    trace.set_tracer_provider(provider)
    tracer = trace.get_tracer(service_name)

    def _export(span: PlatformSpan) -> None:
        with tracer.start_as_current_span(span.name) as ot_span:
            ot_span.set_attribute("chabagan.category", span.category)
            ot_span.set_attribute("chabagan.duration_ms", span.duration_ms)
            ot_span.set_attribute("chabagan.status", span.status)
            for k, v in span.attributes.items():
                if isinstance(v, (str, int, float, bool)):
                    ot_span.set_attribute(k, v)

    return _export
