/** Caminhos de imagens estáticas servidas de `public/images/`. */
export const PUBLIC_IMAGES = {
  /** Regras de uso (fundo, espaço livre, versões): design/identidade-visual/LEIA-ME.md. */
  brand: {
    /** Símbolo comum aos dois produtos, para fundo claro. */
    symbol: "/images/favicon/logo/A-laranja-e-preto/simbolo.svg",
    /** Símbolo para fundo escuro. */
    symbolOnDark: "/images/favicon/logo/B-laranja-e-branco/simbolo.svg",
    vistoria: {
      stacked: "/images/favicon/logo/A-laranja-e-preto/torres-vistorias-empilhada.svg",
      stackedOnDark: "/images/favicon/logo/B-laranja-e-branco/torres-vistorias-empilhada.svg",
      /** Branca e preta, para fundo laranja. */
      onOrange: "/images/favicon/logo/C-branco-e-preto/torres-vistorias-empilhada.svg",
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
  /**
   * Arte própria do carro em estúdio (sem marca de montadora; a placa é a do relatório de exemplo).
   * Modelo 3D "CarConcept", © 2024 Darmstadt Graphics Group GmbH e Eric Chadwick, CC BY 4.0,
   * com pintura, placa, luz e enquadramento alterados. O crédito fica no rodapé da landing.
   */
  studio: {
    hero: {
      1200: "/images/landing/hero-bg-1200.webp",
      1600: "/images/landing/hero-bg-1600.webp",
      2400: "/images/landing/hero-bg-2400.webp",
    },
    heroMobile: {
      800: "/images/landing/hero-bg-mobile-800.webp",
      1200: "/images/landing/hero-bg-mobile-1200.webp",
    },
    front: {
      800: "/images/landing/studio-front-800.webp",
      1400: "/images/landing/studio-front-1400.webp",
    },
    /** Captura do próprio painel, com dados fictícios. */
    vistoriaPanel: {
      800: "/images/landing/vistoria-painel-800.webp",
      1600: "/images/landing/vistoria-painel-1600.webp",
    },
  },
  vehicleBrands: (slug: string) => `/images/vehicle-brands/${slug}.webp` as const,
  consultations: {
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

/** Monta o `srcSet` a partir dos arquivos por largura. */
export function imageSrcSet(files: Readonly<Record<number, string>>): string {
  return Object.entries(files)
    .map(([width, path]) => `${path} ${width}w`)
    .join(", ");
}

/** Pasta de favicons de cada produto (mesmos nomes de arquivo nas duas). */
export const FAVICON_DIRS = {
  consulta: "/images/favicon/favicons/C-branco-e-preto",
  vistoria: "/images/favicon/favicons/B-laranja-e-branco",
} as const;
