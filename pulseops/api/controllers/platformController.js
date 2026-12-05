export function createPlatformController({ incidentService, instanceId, selfTelemetry }) {
  return {
    healthz(req, res) {
      res.json({ ok: true, instanceId });
    },

    metrics(req, res) {
      const body = selfTelemetry ? selfTelemetry.renderOpenMetrics() : "";
      res.type("text/plain; version=0.0.4; charset=utf-8").send(body);
    },

    async readyz(req, res) {
      const status = await incidentService.getReadyz();
      res.status(status.ok ? 200 : 503).json(status);
    },

    services(req, res) {
      res.json(incidentService.getServices());
    },

    async getSlo(req, res) {
      res.json(await incidentService.getSlo());
    },

    async patchSlo(req, res) {
      res.json(await incidentService.patchSlo(req.body || {}, req.actorRole));
    },

    async exportSlo(req, res) {
      const format = req.query.format || "openslo";
      const yamlText = await incidentService.exportSlo(format);
      res.type("text/yaml").send(yamlText);
    },

    async setKillSwitch(req, res) {
      const actor = req.body?.actor || req.actorRole;
      res.json(await incidentService.setKillSwitch({ ...(req.body || {}), actor }));
    },

    async metaHealth(req, res) {
      res.json(await incidentService.getMetaHealth());
    },

    async reportCollectorOutage(req, res) {
      res.json(await incidentService.reportCollectorOutage(req.body || {}));
    },

    async history(req, res) {
      res.json(await incidentService.getHistory(req.params.entityId));
    },
  };
}
