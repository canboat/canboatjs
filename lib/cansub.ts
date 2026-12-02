/**
 * Copyright 2026 CSS Electronics ApS
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// A CSS Electronics CANsub.2 / CANsub.4 (USB or Ethernet CAN interface) as a
// raw CAN source. The CANsub SDK package @csselectronics/node-client, an
// optional dependency like serialport, sets the channel up and streams its
// frames. Each frame is handed on as one CAN frame, which the analyzer joins
// into fast-packet messages, as from canbus.

import { PGN } from '@canboat/ts-pgns'
import { Transform } from 'stream'
import util from 'util'
import _ from 'lodash'

import { CanDevice } from './candevice'
import { CanID, encodeCanId, parseCanId } from './canId'
import { parseActisense } from './stringMsg'
import { toPgn } from './toPgn'
import {
  binToActisense,
  byteStringArray,
  createDebug,
  getPlainPGNs,
  subscribeApp,
  unsubscribeApp
} from './utilities'
import { isFastPacket } from './pgns'

import type { CanFrame, CansubChannel } from '@csselectronics/node-client'

const DEFAULT_CHANNEL = 1
const DEFAULT_BITRATE = 250000
// NMEA 2000's sample point.
const SAMPLE_POINT = 87.5
// The device needs a few seconds before a closed channel can be opened again.
const DEFAULT_RECONNECT_MS = 5000

export type CansubSdk = Pick<
  typeof import('@csselectronics/node-client'),
  'openChannel'
>

// The SDK is an ES module, so it is imported, not required.
function loadCansubSdk(): Promise<CansubSdk> {
  return import('@csselectronics/node-client')
}

export interface CansubOptions {
  app?: any
  providerId?: string
  /** Device hostname (`<id>-eth.local`, `<id>-usb.local`) or IP address. */
  host: string
  /** CAN channel, 1 to 4. */
  channel?: number
  bitrate?: number
  reconnectIntervalMs?: number
  actAsCanDevice?: boolean
  outEvent?: string
  jsonOutEvent?: string
  // Internal: lets tests stand in for the SDK.
  _loadSdk?: () => Promise<CansubSdk>
  [k: string]: any
}

export function CansubStream(this: any, options: CansubOptions) {
  if (new.target === undefined) {
    return new (CansubStream as any)(options)
  }

  Transform.call(this, { objectMode: true })

  if (!options || !options.host) {
    throw new Error('CansubStream: options.host is required')
  }

  this.options = options
  this.host = options.host
  this.channel = Number(options.channel ?? DEFAULT_CHANNEL)
  this.bitrate = Number(options.bitrate ?? DEFAULT_BITRATE)
  this.reconnectIntervalMs = options.reconnectIntervalMs ?? DEFAULT_RECONNECT_MS
  this.actAsCanDevice = options.actAsCanDevice ?? true
  this.loadSdk = options._loadSdk ?? loadCansubSdk

  this.debug = createDebug('canboatjs:cansub', options)
  this.debugOut = createDebug('canboatjs:n2k-out', options)

  this.plainText = false
  this.stopping = false
  this.sentAvailable = false

  this.setProviderStatus =
    options.app && options.app.setProviderStatus
      ? (msg: string) => options.app.setProviderStatus(options.providerId, msg)
      : () => {}
  this.setProviderError =
    options.app && options.app.setProviderError
      ? (msg: string) => options.app.setProviderError(options.providerId, msg)
      : (msg: string) => console.error(`cansub: ${msg}`)

  if (options.app) {
    const outEvents = (options.outEvent || 'nmea2000out')
      .split(',')
      .map((event: string) => event.trim())
    outEvents.forEach((event: string) => {
      subscribeApp(this, options.app, event, (msg: any) => {
        this.sendPGN(msg, false)
      })
    })

    const jsonOutEvents = (options.jsonOutEvent || 'nmea2000JsonOut')
      .split(',')
      .map((event: string) => event.trim())
    jsonOutEvents.forEach((event: string) => {
      subscribeApp(this, options.app, event, (msg: PGN) => {
        this.sendPGN(msg, false)
      })
    })
  }

  this.connect()
}

util.inherits(CansubStream, Transform)

CansubStream.prototype.connect = async function () {
  if (this.stopping) {
    return
  }
  let cansub: CansubChannel
  try {
    if (!this.sdk) {
      this.sdk = await this.loadSdk()
    }
    cansub = await this.sdk.openChannel({
      host: this.host,
      channel: this.channel,
      bitrate: this.bitrate,
      samplePoint: SAMPLE_POINT,
      // Leave the device clock alone (PTP may set it): frames get the
      // receive time here.
      syncTime: false
    })
  } catch (err: any) {
    this.onError(
      /MODULE_NOT_FOUND/.test(err.code)
        ? 'the CANsub SDK is not installed: npm install @csselectronics/node-client'
        : err.message
    )
    this.scheduleReconnect()
    return
  }
  if (this.stopping) {
    cansub.close().catch(() => {})
    return
  }
  this.cansub = cansub
  cansub.on('frames', (frames: CanFrame[]) => this.onFrames(frames))
  cansub.on('error', (err: Error) => this.onError(err.message))
  cansub.on('close', () => this.onClose(cansub))

  this.setProviderStatus(
    `Connected to ${this.host} channel ${this.channel} at ${this.bitrate / 1000} kbit/s`
  )
  if (this.actAsCanDevice && this.options.app && !this.candevice) {
    this.candevice = new CanDevice(this, this.options)
    this.candevice.start()
  }
  if (!this.sentAvailable && this.options.app) {
    this.options.app.emit('nmea2000OutAvailable')
    this.sentAvailable = true
  }
  // Closed before the listeners were attached.
  if (!cansub.isOpen) {
    this.onClose(cansub)
  }
}

CansubStream.prototype.onClose = function (cansub: CansubChannel) {
  if (this.cansub !== cansub) {
    return
  }
  this.cansub = undefined
  if (this.candevice) {
    this.candevice.stop()
    this.candevice = undefined
  }
  if (!this.stopping) {
    this.onError('disconnected, reconnecting...')
    this.scheduleReconnect()
  }
}

CansubStream.prototype.onError = function (msg: string) {
  this.debug(msg)
  this.setProviderError(msg)
}

CansubStream.prototype.scheduleReconnect = function () {
  if (!this.stopping) {
    this.reconnectTimer = setTimeout(
      () => this.connect(),
      this.reconnectIntervalMs
    )
  }
}

CansubStream.prototype.onFrames = function (frames: CanFrame[]) {
  for (const frame of frames) {
    // NMEA 2000 uses extended frames only.
    if (frame.is_error || frame.is_tx || !frame.ide || frame.is_rtr) {
      continue
    }
    const pgn = parseCanId(frame.arbitration_id)
    // Address claims always go through, as from canbus.
    if (
      pgn.pgn != 60928 &&
      this.candevice &&
      this.candevice.cansend &&
      pgn.src === this.candevice.address
    ) {
      continue
    }
    const payload = Buffer.from(frame.data)
    if (this.plainText) {
      this.push(
        binToActisense(pgn, new Date().toISOString(), payload, payload.length)
      )
      continue
    }
    if (
      this.options.app &&
      this.options.app.listenerCount &&
      this.options.app.listenerCount('canboatjs:rawoutput') > 0
    ) {
      this.options.app.emit('canboatjs:rawoutput', {
        pgn,
        length: payload.length,
        data: byteStringArray(payload)
      })
    }
    this.push({ pgn, length: payload.length, data: payload })
  }
}

CansubStream.prototype.sendPGN = function (msg: any, force?: boolean) {
  if (!this.cansub || !this.cansub.isOpen) {
    return
  }
  if (this.actAsCanDevice) {
    if (!this.candevice) {
      return
    }
    if (!this.candevice.cansend && force !== true) {
      // The address claim has not completed yet.
      return
    }
  }

  if (this.options.app) {
    this.options.app.emit('connectionwrite', {
      providerId: this.options.providerId
    })
  }

  let pgn: any
  let buffer: Buffer | undefined
  if (_.isString(msg)) {
    pgn = parseActisense(msg)
    buffer = pgn.data
  } else {
    pgn = msg
    buffer = Buffer.isBuffer(pgn.data) ? pgn.data : toPgn(pgn)
  }
  if (_.isUndefined(pgn.prio)) pgn.prio = 3
  if (_.isUndefined(pgn.dst)) pgn.dst = 255
  if (this.candevice && !pgn.forceSrc) {
    pgn.src = this.candevice.address
  } else if (_.isUndefined(pgn.src)) {
    pgn.src = 0
  }
  if (buffer === undefined) {
    this.debug("can't convert %j", msg)
    return
  }

  const canid = encodeCanId(pgn as CanID)
  const payloads =
    !pgn.frame && isFastPacket(pgn.pgn, buffer.length)
      ? getPlainPGNs(buffer, pgn.pgn, pgn.src)
      : [buffer]

  this.cansub.send(
    payloads.map((payload: Buffer) => ({
      arbitration_id: canid,
      is_extended: true,
      is_fd: false,
      is_brs: false,
      is_rtr: false,
      data: payload
    }))
  )

  payloads.forEach((payload: Buffer) => {
    this.debugOut('sending %s %s', canid.toString(16), payload.toString('hex'))

    if (
      this.options.app &&
      this.options.app.listenerCount &&
      this.options.app.listenerCount('canboatjs:rawsend') > 0
    ) {
      this.options.app.emit('canboatjs:rawsend', {
        knownSrc: true,
        data: { pgn, length: payload.length, data: byteStringArray(payload) }
      })
    }

    // The server sees its own device information too, one frame at a time.
    if (pgn.pgn === 60928 || pgn.pgn === 126996 || pgn.pgn === 126998) {
      this.push({ pgn, length: payload.length, data: payload })
    }
  })
}

CansubStream.prototype._transform = function (
  _chunk: any,
  _encoding: any,
  done: any
) {
  done()
}

CansubStream.prototype.pipe = function (pipeTo: any) {
  if (!pipeTo.fromPgn) {
    this.plainText = true
  }
  return (CansubStream as any).super_.prototype.pipe.call(this, pipeTo)
}

// A destroyed stream (e.g. a failed pipeline) closes the channel too.
CansubStream.prototype._destroy = function (
  err: Error | null,
  callback: (error?: Error | null) => void
) {
  this.end()
  callback(err)
}

CansubStream.prototype.end = function () {
  this.stopping = true
  unsubscribeApp(this)
  if (this.reconnectTimer) {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
  }
  if (this.candevice) {
    this.candevice.stop()
    this.candevice = undefined
  }
  if (this.cansub) {
    const cansub = this.cansub
    this.cansub = undefined
    cansub.close().catch(() => {})
  }
}
