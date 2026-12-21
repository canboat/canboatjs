/**
 * Copyright 2018 Scott Bender (scott@scottbender.net)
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

import { debug } from 'debug'
import { CanID } from './canId'
import { map, padCharsStart, trimChars } from 'lodash/fp'

export const createDebug = (name: string, appOptions: any = undefined) => {
  if (appOptions !== undefined && appOptions.createDebug !== undefined) {
    return appOptions.createDebug(name)
  } else {
    return debug(name)
  }
}

// The fast-packet sequence counter, per PGN and source address. A receiver
// tells consecutive messages of a PGN from a source apart by it.
const fastPacketSequences = new Map<string, number>()

/* The next sequence counter (0-7) for a fast-packet message of `pgn` from
   `src`. */
export function nextFastPacketSequence(pgn?: number, src?: number): number {
  const key = `${pgn}:${src}`
  const sequence = fastPacketSequences.get(key) ?? 0
  fastPacketSequences.set(key, (sequence + 1) & 0x07)
  return sequence
}

/* Split a message into fast-packet frames. Give the PGN and source address
   so consecutive messages get consecutive sequence counters (#517). */
export function getPlainPGNs(buffer: Buffer, pgn?: number, src?: number) {
  const res = []
  let bucket = nextFastPacketSequence(pgn, src) << 5

  const first = Buffer.alloc(8, 0xff)
  first.writeUInt8(bucket++, 0)
  first.writeUInt8(buffer.length, 1)
  buffer.copy(first, 2, 0, 6)
  res.push(first)

  for (let index = 6; index < buffer.length; index += 7) {
    const next = Buffer.alloc(8)
    next.writeUInt8(bucket++, 0)
    let end = index + 7
    let fill = 0
    if (end > buffer.length) {
      fill = end - buffer.length
      end = buffer.length
    }
    buffer.copy(next, 1, index, end)
    if (fill > 0) {
      for (let i = end - index + 1; i < 8; i++) {
        next.writeUInt8(0xff, i)
      }
    }
    res.push(next)
  }
  return res
}

// NMEA 2000 proprietary PGN ranges:
// - 61184, 61440: PDU1 single-frame proprietary
// - 65280–65535: PDU1 proprietary
// - 126720–126975: PDU2 proprietary fast-packet
/** canboat's IS_PGN_PROPRIETARY: the four ranges manufacturers define. */
export function isPGNProprietary(pgn: number): boolean {
  return (
    (pgn >= 0xef00 && pgn <= 0xefff) || // addressed single-frame
    (pgn >= 0xff00 && pgn <= 0xffff) || // non-addressed single-frame
    (pgn >= 0x1ef00 && pgn <= 0x1efff) || // addressed fast-packet
    (pgn >= 0x1ff00 && pgn <= 0x1ffff) // non-addressed fast-packet
  )
}

const m_hex = [
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  'A',
  'B',
  'C',
  'D',
  'E',
  'F'
]

function toHexString(v: number) {
  const msn = (v >> 4) & 0x0f
  const lsn = (v >> 0) & 0x0f
  return m_hex[msn] + m_hex[lsn]
}

export function compute0183Checksum(sentence: string) {
  // skip the $
  let i = 1
  // init to first character
  let c1 = sentence.charCodeAt(i)
  // process rest of characters, zero delimited
  for (i = 2; i < sentence.length; ++i) {
    c1 = c1 ^ sentence.charCodeAt(i)
  }
  return '*' + toHexString(c1)
}

export function binToActisense(
  pgn: CanID,
  timestamp: string,
  data: Buffer,
  length: number
) {
  const arr: string[] = []
  return (
    timestamp +
    `,${pgn.prio},${pgn.pgn},${pgn.src},${pgn.dst},${length},` +
    new Uint32Array(data)
      .reduce(function (acc, i) {
        acc.push(i.toString(16))
        return acc
      }, arr)
      .map((x) => (x.length === 1 ? '0' + x : x))
      .join(',')
  )
}

export const trimWrap = trimChars('()<>[]')
export const rmChecksum = (str: string) =>
  str.includes('*') ? str.split('*', 1)[0] : str
export const arrBuff = (arr: string[], encoding: BufferEncoding = 'hex') =>
  Buffer.from(arr.join(''), encoding)
export const hexByte = (x: number) =>
  padCharsStart('0', 2, Number(x).toString(16))
export const byteString = (data: Buffer, separator = ',') =>
  // Uint32Array map method doesn't work as expect. _.map does.
  map(exports.hexByte, new Uint32Array(data)).join(separator)
export const byteStringArray = (data: Buffer) =>
  // Uint32Array map method doesn't work as expect. _.map does.
  map(exports.hexByte, new Uint8Array(data))

export type FilterOptions = {
  pgn?: number | string | (number | string)[] | undefined
  id?: string | string[] | undefined
  manufacturer?: string | string[] | undefined
  src?: number | string | (number | string)[] | undefined
  dst?: number | string | (number | string)[] | undefined
  filter?: string | undefined
}

export type FilterConfig = {
  pgn_filter?: number[]
  id_filter?: string[]
  manufacturer_filter?: string[]
  src_filter?: number[]
  dst_filter?: number[]
  js_filter?: (pgn: any) => boolean
}

export const setupFilters = (filterOptions: FilterOptions): FilterConfig => {
  let pgn_filter: number[] | undefined = undefined

  if (filterOptions.pgn !== undefined) {
    if (Array.isArray(filterOptions.pgn)) {
      pgn_filter = filterOptions.pgn.map((p) =>
        typeof p === 'string' ? Number(p) : p
      )
    } else {
      pgn_filter = [
        typeof filterOptions.pgn === 'string'
          ? Number(filterOptions.pgn)
          : filterOptions.pgn
      ]
    }
  }

  let src_filter: number[] | undefined = undefined
  if (filterOptions.src !== undefined) {
    if (Array.isArray(filterOptions.src)) {
      src_filter = filterOptions.src.map((s) =>
        typeof s === 'string' ? Number(s) : s
      )
    } else {
      src_filter = [
        typeof filterOptions.src === 'string'
          ? Number(filterOptions.src)
          : filterOptions.src
      ]
    }
  }

  let dst_filter: number[] | undefined = undefined
  if (filterOptions.dst !== undefined) {
    if (Array.isArray(filterOptions.dst)) {
      dst_filter = filterOptions.dst.map((d) =>
        typeof d === 'string' ? Number(d) : d
      )
    } else {
      dst_filter = [
        typeof filterOptions.dst === 'string'
          ? Number(filterOptions.dst)
          : filterOptions.dst
      ]
    }
  }

  let manufacturer_filter: string[] | undefined = undefined
  if (filterOptions.manufacturer !== undefined) {
    if (Array.isArray(filterOptions.manufacturer)) {
      manufacturer_filter = filterOptions.manufacturer
    } else {
      manufacturer_filter = [filterOptions.manufacturer]
    }
  }

  let id_filter: string[] | undefined = undefined
  if (filterOptions.id !== undefined) {
    if (Array.isArray(filterOptions.id)) {
      id_filter = filterOptions.id
    } else {
      id_filter = [filterOptions.id]
    }
  }

  let js_filter: ((pgn: any) => boolean) | undefined = undefined

  const filter = filterOptions.filter

  if (filter !== undefined && filter.length > 0) {
    try {
      js_filter = new Function('pgn', `return ${filter}`) as (
        pgn: any
      ) => boolean
    } catch (e: any) {
      console.error(`Invalid filter expression: ${e.message}`)
      //process.exit(1)
    }
  }

  return {
    pgn_filter,
    manufacturer_filter,
    src_filter,
    dst_filter,
    js_filter,
    id_filter
  }
}

export const filterPGN = (pgn: any, filter: FilterConfig): boolean => {
  if (
    (filter.src_filter === undefined ||
      filter.src_filter.length === 0 ||
      filter.src_filter.find((s: number) => pgn.src === s)) &&
    (filter.dst_filter === undefined ||
      filter.dst_filter.length === 0 ||
      filter.dst_filter.find((d: number) => pgn.dst === d)) &&
    (filter.manufacturer_filter === undefined ||
      filter.manufacturer_filter.length === 0 ||
      filter.manufacturer_filter.find(
        (m: string) => pgn.fields?.manufacturerCode === m
      ))
  ) {
    // Check if PGN passes either filter (when filters are defined)
    const hasPgnFilter =
      filter.pgn_filter !== undefined && filter.pgn_filter.length > 0
    const hasIdFilter =
      filter.id_filter !== undefined && filter.id_filter.length > 0

    if (hasPgnFilter || hasIdFilter) {
      const passesNumberFilter =
        hasPgnFilter && filter.pgn_filter!.includes(pgn.pgn)
      const passesIdFilter = hasIdFilter && filter.id_filter!.includes(pgn.id)

      if (!passesNumberFilter && !passesIdFilter) {
        return false
      }
    }

    if (filter.js_filter !== undefined) {
      try {
        return filter.js_filter(pgn)
      } catch (e: any) {
        console.error(`Error evaluating filter on PGN ${pgn.pgn}: ${e.message}`)
        return false
      }
    }
    return true
  }

  return false
}

type AppSubscription = {
  app: any
  event: string
  handler: (...args: any[]) => void
}

/**
 * Listen for `event` on the server's `app` on behalf of `owner` (a
 * transport), remembering it so that unsubscribeApp can take it off again:
 * a transport that ends, or reconnects, must not leave its handlers on the
 * shared app (#431).
 *
 * The handler runs inside the emitter's `app.emit()`, so whatever it throws
 * would land in the code that emitted the event: a plugin sending a PGN
 * whose value doesn't fit its field (toPgn throws since 4.0.0-beta.8) would
 * crash, taking the server down when it sends from a timer, and the other
 * outputs listening on the same event would not get the PGN. So a throw is
 * caught here and logged, and the other outputs still get the PGN (#604).
 * It is logged rather than reported with setProviderError: the gateway is
 * still working, and Signal K would show the connection as in error until
 * its next status, usually the next reconnect.
 */
export function subscribeApp(
  owner: any,
  app: any,
  event: string,
  handler: (...args: any[]) => void
) {
  const guarded = (...args: any[]) => {
    try {
      handler(...args)
    } catch (err: unknown) {
      try {
        reportSendError(owner, event, args[0], err)
      } catch {
        // Reporting is best-effort: a thrown value whose text can't be
        // made must not escape either.
        try {
          console.error(`error sending ${event} message`)
        } catch {
          // nothing more to do
        }
      }
    }
  }
  app.on(event, guarded)
  const subscriptions: AppSubscription[] = (owner.appSubscriptions ??= [])
  subscriptions.push({ app, event, handler: guarded })
}

// How often the same send error is logged again, and how many distinct
// errors are remembered, so a plugin sending the same bad value from a timer
// gives one line a minute, not one per PGN.
const SEND_ERROR_INTERVAL_MS = 60 * 1000
const SEND_ERROR_MAX_KEYS = 1000
const sendErrorsSeen = new Map<string, { last: number; suppressed: number }>()

function reportSendError(owner: any, event: string, msg: any, err: unknown) {
  // Every part is read defensively, so a message or error with a throwing
  // getter still gets a (throttled) line rather than the bare fallback.
  let reason: string
  try {
    reason = err instanceof Error ? String(err.message) : String(err)
  } catch {
    reason = 'unprintable error' // e.g. Object.create(null)
  }
  // One record per line: a plugin-supplied text quoted in the message must
  // not start lines that lack the provider and PGN.
  reason = reason.replace(/[\r\n]+/g, ' ')
  let what = `${event} message`
  try {
    const pgn = msg !== null && typeof msg === 'object' ? msg.pgn : undefined
    if (typeof pgn === 'number' || typeof pgn === 'string') {
      what = `outbound PGN ${pgn}`
    }
  } catch {
    // a throwing pgn getter: keep the event name
  }
  let providerId: unknown
  try {
    providerId = owner?.options?.providerId ?? owner?.providerId
  } catch {
    providerId = undefined
  }
  // "error sending", not "not sent": the handler may have handed the
  // frames on before the throw (an observer of connectionwrite, say).
  const text = `${providerId !== undefined ? `${providerId}: ` : ''}error sending ${what}: ${reason}`

  // The encoder puts the rejected value in its message, so a plugin sending
  // ever-changing bad values would make every text new: throttle on the
  // reason with its numbers taken out (the provider and PGN as they are),
  // and log the text itself.
  const key = [
    providerId,
    what,
    reason.replace(/-?\d+(\.\d+)?(e[+-]?\d+)?/gi, '#')
  ].join('\u0000')
  const now = Date.now()
  const seen = sendErrorsSeen.get(key)
  if (seen !== undefined && now - seen.last < SEND_ERROR_INTERVAL_MS) {
    seen.suppressed++
    return
  }
  if (seen === undefined && sendErrorsSeen.size >= SEND_ERROR_MAX_KEYS) {
    // Drop the records whose minute is over; if that frees nothing, drop
    // the oldest one, not every active throttle.
    for (const [k, v] of sendErrorsSeen) {
      if (now - v.last >= SEND_ERROR_INTERVAL_MS && v.suppressed === 0) {
        sendErrorsSeen.delete(k)
      }
    }
    if (sendErrorsSeen.size >= SEND_ERROR_MAX_KEYS) {
      sendErrorsSeen.delete(sendErrorsSeen.keys().next().value as string)
    }
  }
  const suppressed = seen?.suppressed ?? 0
  sendErrorsSeen.delete(key) // re-insert: the Map's order is oldest first
  sendErrorsSeen.set(key, { last: now, suppressed: 0 })
  console.error(
    suppressed > 0 ? `${text} (${suppressed} more since last logged)` : text
  )
}

/** Forget which send errors were logged; for tests. */
export function resetSendErrorLog() {
  sendErrorsSeen.clear()
}

/** Take every handler subscribeApp added for `owner` off the app. */
export function unsubscribeApp(owner: any) {
  const subscriptions: AppSubscription[] = owner.appSubscriptions ?? []
  for (const { app, event, handler } of subscriptions) {
    app.removeListener(event, handler)
  }
  owner.appSubscriptions = []
}

/**
 * The app events a driver listens on for frames to send: `names`, a
 * comma-separated list, or `fallback` when it is not set, each event once
 * so a frame isn't sent twice. An event that is also `txEvent`, the one the
 * driver emits its encoded output on, is left out with an error, since
 * listening on it would feed the driver its own output again and again
 * (#550).
 */
export function listenEvents(
  names: string | undefined,
  fallback: string,
  txEvent: string
): string[] {
  return (names || fallback)
    .split(',')
    .map((event) => event.trim())
    .filter((event, index, events) => events.indexOf(event) === index)
    .filter((event) => {
      if (event === txEvent) {
        console.error(
          `canboatjs: not listening on '${event}', it is also the transmit event`
        )
        return false
      }
      return true
    })
}
