import https from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { HueResource } from './hue-v2-client';

export interface HueEventEnvelope {
    creationtime?: string;
    id?: string;
    type?: string;
    data?: HueResource[];
}

export interface HueEventStreamOptions {
    address: string;
    applicationKey: string;
    reconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
}

export interface HueEventStreamHandlers {
    onUpdate: (resource: HueResource) => void | Promise<void>;
    onAdd?: (resource: HueResource) => void | Promise<void>;
    onDelete?: (resource: HueResource) => void | Promise<void>;
    onConnected?: () => void;
    onDisconnected?: () => void;
    onError?: (error: Error) => void;
}

/**
 * Lightweight client for the Hue API v2 Server-Sent Event stream.
 * No EventSource dependency is needed and the Bridge's self-signed TLS
 * certificate is handled the same way as in the REST client.
 */
export class HueEventStream {
    private readonly url: URL;
    private readonly applicationKey: string;
    private readonly reconnectDelayMs: number;
    private readonly maxReconnectDelayMs: number;
    private reconnectAttempt = 0;
    private readonly agent = new https.Agent({ rejectUnauthorized: false });
    private request?: ClientRequest;
    private response?: IncomingMessage;
    private reconnectTimer?: NodeJS.Timeout;
    private connectTimer?: NodeJS.Timeout;
    private stopped = true;
    private handlers?: HueEventStreamHandlers;
    private eventQueue: Promise<void> = Promise.resolve();

    public constructor(options: HueEventStreamOptions) {
        this.url = new URL(`https://${options.address}/eventstream/clip/v2`);
        this.applicationKey = options.applicationKey;
        this.reconnectDelayMs = options.reconnectDelayMs ?? 3_000;
        this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    }

    public start(handlers: HueEventStreamHandlers): void {
        if (!this.stopped) return;
        this.handlers = handlers;
        this.stopped = false;
        this.connect();
    }

    public stop(): void {
        this.stopped = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = undefined;
        }
        this.clearConnectTimer();
        const response = this.response;
        const request = this.request;
        this.response = undefined;
        this.request = undefined;
        response?.destroy();
        request?.destroy();
        this.agent.destroy();
    }

    private connect(): void {
        if (this.stopped || this.request) {
            return;
        }

        let buffer = '';

        // Only the current request may trigger a reconnect. Late events from an
        // old socket must not clear or destroy a newer connection.
        const disconnect = (error?: Error): void => {
            if (this.stopped || this.request !== request) {
                return;
            }

            this.clearConnectTimer();
            const response = this.response;
            this.response = undefined;
            this.request = undefined;
            response?.destroy();
            request.destroy();

            if (error) {
                this.handlers?.onError?.(error);
            }
            this.handlers?.onDisconnected?.();
            this.scheduleReconnect();
        };

        const request: ClientRequest = https.get(
            this.url,
            {
                agent: this.agent,
                headers: {
                    Accept: 'text/event-stream',
                    'hue-application-key': this.applicationKey,
                },
            },
            response => {
                response.on('error', error => disconnect(error));
                if (this.stopped || this.request !== request) {
                    response.destroy();
                    return;
                }
                this.clearConnectTimer();
                this.response = response;

                if (response.statusCode !== 200) {
                    disconnect(new Error(`Hue event stream returned HTTP ${response.statusCode ?? 'unknown'}`));
                    return;
                }

                this.reconnectAttempt = 0;
                response.setEncoding('utf8');
                response.on('data', (chunk: string) => {
                    if (this.stopped || this.request !== request) return;
                    buffer += chunk;
                    buffer = this.consumeSseFrames(buffer);
                });
                response.on('end', () => disconnect());
                response.on('close', () => disconnect());
                response.on('aborted', () => disconnect());
                this.handlers?.onConnected?.();
            },
        );

        this.request = request;
        request.on('error', error => disconnect(error));
        request.on('close', () => disconnect());

        // Detect half-open TCP connections, even when Hue sends no events.
        request.setSocketKeepAlive(true, 10_000);

        // Bound connection setup only; an established SSE stream may be idle.
        this.connectTimer = setTimeout(() => {
            disconnect(new Error('Hue event stream connection timed out'));
        }, 15_000);
    }

    private clearConnectTimer(): void {
        if (this.connectTimer) {
            clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
    }

    /** Parse complete SSE frames and return the unconsumed tail. */
    private consumeSseFrames(buffer: string): string {
        const normalized = buffer.replace(/\r\n/g, '\n');
        const frames = normalized.split('\n\n');
        const tail = frames.pop() ?? '';

        for (const frame of frames) {
            const dataLines = frame
                .split('\n')
                .filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).trimStart());

            if (dataLines.length === 0) {
                continue;
            }

            try {
                const payload = JSON.parse(dataLines.join('\n')) as unknown;
                this.enqueuePayload(payload);
            } catch (error) {
                this.handlers?.onError?.(
                    error instanceof Error ? error : new Error(`Could not parse Hue event: ${String(error)}`),
                );
            }
        }

        return tail;
    }

    private enqueuePayload(payload: unknown): void {
        if (!Array.isArray(payload)) {
            return;
        }

        this.eventQueue = this.eventQueue
            .then(async () => {
                for (const rawEnvelope of payload) {
                    if (!this.isEnvelope(rawEnvelope) || !Array.isArray(rawEnvelope.data)) {
                        continue;
                    }
                    for (const resource of rawEnvelope.data) {
                        if (!this.isHueResourceUpdate(resource)) continue;
                        if (rawEnvelope.type === 'update') {
                            await this.handlers?.onUpdate(resource);
                        } else if (rawEnvelope.type === 'add') {
                            await this.handlers?.onAdd?.(resource);
                        } else if (rawEnvelope.type === 'delete') {
                            await this.handlers?.onDelete?.(resource);
                        }
                    }
                }
            })
            .catch(error => {
                this.handlers?.onError?.(error instanceof Error ? error : new Error(String(error)));
            });
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) {
            return;
        }

        const delay = Math.min(
            this.maxReconnectDelayMs,
            this.reconnectDelayMs * Math.pow(2, this.reconnectAttempt),
        );
        this.reconnectAttempt++;

        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.connect();
        }, delay);
    }

    private isEnvelope(value: unknown): value is HueEventEnvelope {
        return typeof value === 'object' && value !== null;
    }

    private isHueResourceUpdate(value: unknown): value is HueResource {
        if (typeof value !== 'object' || value === null) {
            return false;
        }
        const resource = value as Record<string, unknown>;
        return typeof resource.id === 'string' && typeof resource.type === 'string';
    }
}
