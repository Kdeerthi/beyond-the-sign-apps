import type { NextConfig } from 'next';
const config: NextConfig = {
  transpilePackages: ['@bts/shared'],
  turbopack: { root: process.cwd() },
  async headers() {
    return [{source: '/:path*',headers:[
      {key:'X-Content-Type-Options', value:'nosniff'},
      {key:'X-Frame-Options', value:'DENY'},
      {key:'Referrer-Policy', value:'no-referrer'},
      {key:'Cache-Control', value:'private, no-store'},
      {key:'Permissions-Policy', value:'camera=(self), microphone=()'},
    ]}];
  },
};
export default config;
