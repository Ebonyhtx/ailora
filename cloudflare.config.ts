const config = {
  worker: {
    name: 'ailora-website',
    compatibilityDate: '2026-12-12',
    workersDev: true,
    domains: ['ailora.cloud', 'www.ailora.cloud'],
    assets: {
      htmlHandling: 'auto-trailing-slash',
      notFoundHandling: '404-page',
    },
    observability: {
      enabled: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.1,
      },
    },
  },
};

export default config;
