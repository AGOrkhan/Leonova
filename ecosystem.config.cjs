// pm2 config: `npm run build` first, then `pm2 start ecosystem.config.cjs`
module.exports = {
  apps: [
    {
      name: "leonova",
      script: "dist/cli.js",
      args: "start",
      node_args: "--disable-warning=ExperimentalWarning",
      cwd: __dirname,
      autorestart: true,
      restart_delay: 10000,
      max_restarts: 50,
    },
  ],
};
