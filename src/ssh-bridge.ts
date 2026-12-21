import { ChildProcess, spawn } from 'child_process';
import { chmodSync, existsSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import * as net from 'net';

export interface JumpBridgeConfig {
  socketPath: string;
  hostName: string;
  port: number;
  proxyJump: string;
}

export interface JumpBridgeHandle {
  server: net.Server;
  close: () => void;
}

export function buildJumpSshTargetArgs(proxyJump: string): { jumpFlags: string[]; targetHost: string } {
  const hops = proxyJump.split(',').map((hop) => hop.trim()).filter(Boolean);
  if (hops.length === 0) {
    throw new Error('ProxyJump must not be empty.');
  }
  if (hops.length === 1) {
    return { jumpFlags: [], targetHost: hops[0] };
  }
  return {
    jumpFlags: ['-J', hops.slice(0, -1).join(',')],
    targetHost: hops[hops.length - 1],
  };
}

export function buildOnDemandJumpArgs(hostName: string, port: number, proxyJump: string): string[] {
  const { jumpFlags, targetHost } = buildJumpSshTargetArgs(proxyJump);
  return [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes',
    ...jumpFlags,
    '-W', `${hostName}:${port}`,
    '--',
    targetHost,
  ];
}

function killChildSafe(child: ChildProcess): void {
  if (child.killed || child.exitCode !== null) {
    return;
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // Already exited.
  }
}

export function startOnDemandJumpBridge(config: JumpBridgeConfig): Promise<JumpBridgeHandle> {
  return new Promise((resolve, reject) => {
    const activeChildren = new Set<ChildProcess>();
    const errFilePath = `${config.socketPath}.err`;
    const sshArgs = buildOnDemandJumpArgs(config.hostName, config.port, config.proxyJump);

    try {
      if (existsSync(config.socketPath)) {
        unlinkSync(config.socketPath);
      }
    } catch {
      // Ignore stale unlink failure.
    }

    const server = net.createServer({ allowHalfOpen: true }, (conn) => {
      rmSync(errFilePath, { force: true });

      const child = spawn('ssh', sshArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
      activeChildren.add(child);
      let stderrBuf = '';
      let sentBytes = 0;

      child.stderr.on('data', (chunk: Buffer | string) => {
        stderrBuf += chunk.toString();
        if (stderrBuf.length > 1024) {
          stderrBuf = stderrBuf.slice(-1024);
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        sentBytes += chunk.length;
        if (!conn.destroyed) {
          if (!conn.write(chunk)) {
            child.stdout.pause();
            conn.once('drain', () => child.stdout.resume());
          }
        }
      });

      child.stdout.on('end', () => {
        if (sentBytes > 0 && !conn.destroyed) {
          conn.end();
        }
      });

      conn.on('data', (chunk: Buffer) => {
        if (!child.stdin.destroyed) {
          if (!child.stdin.write(chunk)) {
            conn.pause();
            child.stdin.once('drain', () => conn.resume());
          }
        }
      });

      conn.on('end', () => {
        if (!child.stdin.destroyed) {
          child.stdin.end();
        }
      });

      conn.on('error', () => {
        killChildSafe(child);
      });

      conn.on('close', () => {
        killChildSafe(child);
      });

      child.stdin.on('error', () => {
        // Ignore broken pipe when ssh exits early.
      });

      child.once('error', (err) => {
        activeChildren.delete(child);
        if (sentBytes === 0) {
          try {
            writeFileSync(errFilePath, `${err.message}\n`, { encoding: 'utf8', mode: 0o644 });
          } catch {
            // Ignore write errors during teardown.
          }
        }
        conn.destroy();
      });

      child.once('close', (code) => {
        activeChildren.delete(child);
        if (sentBytes === 0 && (code !== 0 || stderrBuf.trim())) {
          const message = stderrBuf.trim().slice(0, 512) || `ssh jump via ${config.proxyJump} exited with code ${code ?? 'null'}`;
          try {
            writeFileSync(errFilePath, `${message}\n`, { encoding: 'utf8', mode: 0o644 });
          } catch {
            // Ignore write errors during teardown.
          }
        }
        if (!conn.destroyed) {
          conn.end();
        }
      });
    });

    server.once('error', reject);
    server.listen(config.socketPath, () => {
      try {
        chmodSync(config.socketPath, 0o600);
      } catch {
        // Ignore chmod errors.
      }
      resolve({
        server,
        close: () => {
          for (const child of activeChildren) {
            killChildSafe(child);
          }
          activeChildren.clear();
          try {
            server.close();
          } catch {
            // Ignore close errors.
          }
          rmSync(config.socketPath, { force: true });
          rmSync(errFilePath, { force: true });
        },
      });
    });
  });
}

// Standalone entry point used by `--web` mode so the bridge can stay detached
// in its own process group and be torn down by the tmux launcher cleanup trap.
if (require.main === module) {
  const [socketPath, hostName, rawPort, proxyJump] = process.argv.slice(2);
  const port = Number(rawPort);
  if (!socketPath || !hostName || !Number.isInteger(port) || port <= 0 || port > 65535 || !proxyJump) {
    console.error('Usage: ssh-bridge <socketPath> <hostName> <port> <proxyJump>');
    process.exit(2);
  }
  startOnDemandJumpBridge({ socketPath, hostName, port, proxyJump })
    .then((handle) => {
      const shutdown = (): void => {
        handle.close();
        process.exit(0);
      };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
