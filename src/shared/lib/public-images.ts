/** Caminhos de imagens estáticas servidas de `public/images/`. */
export const PUBLIC_IMAGES = {
  /** Regras de uso (fundo, espaço livre, versões): design/identidade-visual/LEIA-ME.md. */
  brand: {
    /** Símbolo comum aos dois produtos, para fundo claro. */
    symbol: "/images/favicon/logo/A-laranja-e-preto/simbolo.svg",
    vistoria: {
      stacked: "/images/favicon/logo/A-laranja-e-preto/torres-vistorias-empilhada.svg",
      stackedOnDark: "/images/favicon/logo/B-laranja-e-branco/torres-vistorias-empilhada.svg",
      /** Raster (2000×706) para PDF e Excel, sempre em fundo branco. */
      stackedRaster: "/images/favicon/logo/A-laranja-e-preto/torres-vistorias-empilhada.png",
    },
    consulta: {
      horizontal: "/images/favicon/logo/A-laranja-e-preto/torres-consulta-horizontal.svg",
      horizontalOnDark: "/images/favicon/logo/B-laranja-e-branco/torres-consulta-horizontal.svg",
      /** Quadrada (1200×1200), para compartilhamento (og:image). */
      social: "/images/favicon/imagens-de-exemplo/C-branco-e-preto-consulta.png",
    },
  },
  auth: {
    inspection: "/images/auth/inspection.webp",
  },
  vehicleBrands: (slug: string) => `/images/vehicle-brands/${slug}.webp` as const,
  consultations: {
    /** Hero full-bleed (Unsplash License) — landscape cinematográfico. */
    hero: "/images/consultations/hero-bg-1920.webp",
    /** Auth login — imagem exclusiva (Unsplash License). */
    auth: "/images/consultations/auth-bg-1600.webp",
    sampleReport: {
      front: "/images/consultations/sample-report/front.webp",
      rear: "/images/consultations/sample-report/rear.webp",
      side: "/images/consultations/sample-report/side.webp",
      interior: "/images/consultations/sample-report/interior.webp",
    },
  },
  laudo: {
    vehicleTopView: "/images/laudo/vehicle-top-view.webp",
    sections: {
      vehicle: "/images/laudo/sections/vehicle.webp",
      inspection: "/images/laudo/sections/inspection.webp",
      camera: "/images/laudo/sections/camera.webp",
      checklist: "/images/laudo/sections/checklist.webp",
      damage: "/images/laudo/sections/damage.webp",
      authenticity: "/images/laudo/sections/authenticity.webp",
      conclusion: "/images/laudo/sections/conclusion.webp",
      paint: "/images/laudo/sections/paint.webp",
      opinion: "/images/laudo/sections/opinion.webp",
      legal: "/images/laudo/sections/legal.webp",
      market: "/images/laudo/sections/market.webp",
      structure: "/images/laudo/sections/structure.webp",
    },
  },
} as const;

/** Pasta de favicons de cada produto (mesmos nomes de arquivo nas duas). */
export const FAVICON_DIRS = {
  consulta: "/images/favicon/favicons/C-branco-e-preto",
  vistoria: "/images/favicon/favicons/B-laranja-e-branco",
} as const;
