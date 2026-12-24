import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import vercel from '@astrojs/vercel';

export default defineConfig({
  // Adresse publique du site (sert au sitemap et aux liens canoniques).
  site: 'https://dessins-mael.vercel.app',
  trailingSlash: 'ignore',
  // Pages statiques ; seule l'API d'admin (/api/admin) tourne sur le serveur.
  output: 'static',
  adapter: vercel(),
  // Domaines sous lesquels le site répond (le serveur ne croit que ceux-là). Sans cette liste, Astro prend
  // l'adresse pour « localhost » et refuse les formulaires envoyés depuis le site (courrier des lecteurs : erreur 403).
  security: {
    allowedDomains: [{ hostname: 'dessins-mael.vercel.app', protocol: 'https' }, { hostname: '*.vercel.app', protocol: 'https' }],
  },
  integrations: [sitemap({ filter: (page) => !page.includes('/404') && !page.includes('/admin') })],
  image: {
    // Largeurs générées pour les planches (srcset).
    breakpoints: [600, 1200, 1800],
  },
});
