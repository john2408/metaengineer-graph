// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

// Project page deployed at https://john2408.github.io/metaengineer-graph/
export default defineConfig({
  site: 'https://john2408.github.io',
  base: '/metaengineer-graph',
  integrations: [
    starlight({
      title: 'MetaEngineer Graph',
      description:
        'Graph-driven product development with agent terminals, independent reviews and human decisions.',
      // Dark tile in the light theme, light tile in the dark theme (as in the app).
      logo: {
        light: './src/assets/logo.svg',
        dark: './src/assets/logo-dark.svg',
        alt: 'MetaEngineer Graph',
      },
      favicon: '/favicon.svg',
      head: [
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'preconnect',
            href: 'https://fonts.gstatic.com',
            crossorigin: true,
          },
        },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500&display=swap',
          },
        },
      ],
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/john2408/metaengineer-graph',
        },
      ],
      editLink: {
        baseUrl:
          'https://github.com/john2408/metaengineer-graph/edit/main/website/',
      },
      customCss: ['./src/styles/theme.css'],
      sidebar: [
        {
          label: 'Start here',
          items: [
            { label: 'Overview', slug: 'index' },
            { label: 'Install and run', slug: 'getting-started/install' },
            { label: 'Agent plugins', slug: 'getting-started/plugins' },
          ],
        },
        {
          label: 'Guides',
          items: [
            { label: 'The bike-shop demo', slug: 'guides/bike-shop-demo' },
            {
              label: 'Products and graphs',
              slug: 'guides/products-and-graphs',
            },
            { label: 'Gates and evidence', slug: 'guides/gates-and-evidence' },
            {
              label: 'Sessions and templates',
              slug: 'guides/sessions-and-templates',
            },
            {
              label: 'Terminals and agents',
              slug: 'guides/terminals-and-agents',
            },
            { label: 'Files', slug: 'guides/files' },
            {
              label: 'Connect your harnesses',
              slug: 'guides/connect-harnesses',
            },
            {
              label: 'Autonomous mode and swarm',
              slug: 'guides/autonomous-and-swarm',
            },
          ],
        },
        {
          label: 'Reference',
          items: [
            { label: 'mg CLI', slug: 'reference/mg-cli' },
            { label: 'Skills', slug: 'reference/skills' },
            {
              label: 'Storage and security',
              slug: 'reference/storage-and-security',
            },
          ],
        },
        {
          label: 'Project',
          items: [
            { label: 'Contributing', slug: 'about/contributing' },
            { label: 'License', slug: 'about/license' },
          ],
        },
      ],
    }),
  ],
});
