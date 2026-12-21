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

import { PGN } from '@canboat/ts-pgns'
import {
  createDebug,
  listenEvents,
  subscribeApp,
  unsubscribeApp
} from './utilities'
import { Transform } from 'stream'
import { toPgn, pgnToiKonvertSerialFormat } from './toPgn'
import { Parser } from './fromPgn'
import _ from 'lodash'
import { defaultTransmitPGNs } from './codes'
import util from 'util'

//const pgnsSent = {}

/**
 * A Digital Yacht iKonvert (serial) or NavLink2 (`options.tcp`) gateway.
 *
 * Frames to send arrive as app events: Actisense strings or canboat JSON on
 * `options.outEvent` (default `nmea2000out`), canboat JSON on
 * `options.jsonOutEvent` (default `nmea2000JsonOut`); both take a
 * comma-separated list. The encoded output goes to the transport on
 * `options.txEvent` (default `navlink2-out` over TCP, `ikonvertOut` over
 * serial).
 */
export function iKonvertStream(this: any, options: any) {
  if (this == undefined) {
    return new (iKonvertStream as any)(options)
  }

  this.debug = createDebug('canboatjs:ikonvert', options)
  this.debugOut = createDebug('canboatjs:n2k-out', options)

  Transform.call(this, {
    objectMode: true
  })

  this.isTcp = options.tcp === true
  this.allowFactoryReset = this.isTcp && options.allowFactoryReset === true

  // The event the encoded output goes to the transport on.
  this.outEvent =
    options.txEvent || (this.isTcp ? 'navlink2-out' : 'ikonvertOut')

  this.plainText = false
  this.reconnect = options.reconnect || true
  this.options = options
  this.cansend = false
  this.buffer = Buffer.alloc(500)
  this.bufferOffset = 0
  this.start()

  this.setProviderStatus =
    options.app && options.app.setProviderStatus
      ? (msg: string) => {
          options.app.setProviderStatus(options.providerId, msg)
        }
      : () => {}
  this.setProviderError =
    options.app && options.app.setProviderError
      ? (msg: string) => {
          options.app.setProviderError(options.providerId, msg)
        }
      : () => {}

  this.transmitPGNs = defaultTransmitPGNs
  if (this.options.transmitPGNs) {
    this.transmitPGNs = _.union(this.transmitPGNs, this.options.transmitPGNs)
  }

  // eslint-disable-next-line @typescript-eslint/no-this-alias
  const that = this

  if (this.options.app) {
    listenEvents(this.options.outEvent, 'nmea2000out', this.outEvent).forEach(
      (event: string) => {
        subscribeApp(this, options.app, event, (msg: string) => {
          if (typeof msg === 'string') {
            that.sendActisensePGN(msg)
          } else {
            that.sendPGN(msg)
          }
          options.app.emit('connectionwrite', {
            providerId: options.providerId
          })
        })
      }
    )
    listenEvents(
      options.jsonOutEvent,
      'nmea2000JsonOut',
      this.outEvent
    ).forEach((event: string) => {
      subscribeApp(this, options.app, event, (msg: PGN) => {
        that.sendPGN(msg)
        options.app.emit('connectionwrite', { providerId: options.providerId })
      })
    })

    this.isSetup = false
    //this.cansend = true
    this.state = 0
    this.setupCommands = this.getSetupCommands()
    this.expecting = false

    this.debug('started')
  }
}

util.inherits(iKonvertStream, Transform)

iKonvertStream.prototype.start = function () {}

iKonvertStream.prototype.sendString = function (msg: string) {
  this.debugOut('sending %s', msg)
  if (this.isTcp) {
    msg = msg + '\n\r'
  }
  this.options.app.emit(this.outEvent, msg)
}

iKonvertStream.prototype.sendPGN = function (pgn: PGN) {
  if (this.cansend) {
    //let now = Date.now()
    //let lastSent = pgnsSent[pgn.pgn]
    const msg = pgnToiKonvertSerialFormat(pgn)
    if (this.options.app.listenerCount('canboatjs:rawsend') > 0) {
      this.options.app.emit('canboatjs:rawsend', { data: msg })
    }
    this.sendString(msg)
    //pgnsSent[pgn.pgn] = now
  }
}

iKonvertStream.prototype.sendActisensePGN = function (msg: string) {
  if (this.cansend) {
    if (!this.parser) {
      this.parser = new Parser(this.options)

      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const that = this
      this.parser.on('error', (pgn: PGN, error: any) => {
        console.error(`Error parsing ${pgn.pgn} ${error}`)
        console.error(error.stack)
      })

      this.parser.on('pgn', (pgn: PGN) => {
        //let now = Date.now()
        //let lastSent = pgnsSent[pgn.pgn]
        const msg = pgnToiKonvertSerialFormat(pgn)
        if (this.options.app.listenerCount('canboatjs:rawsend') > 0) {
          this.options.app.emit('canboatjs:rawsend', { data: msg })
        }
        that.sendString(msg)
        //pgnsSent[pgn.pgn] = now
      })
    }
    this.parser.parseString(msg)
  }
}

iKonvertStream.prototype.setup = function () {
  let txPgns = '$PDGY,TX_LIST'
  this.transmitPGNs.forEach((pgn: number) => {
    txPgns = txPgns + `,${pgn}`
  })
  this.debug('sending pgn tx list')
  this.sendString(txPgns)
}

iKonvertStream.prototype.getSetupCommands = function () {
  let txPgns = '$PDGY,TX_LIST'
  this.transmitPGNs.forEach((pgn: number) => {
    txPgns = txPgns + `,${pgn}`
  })

  const setupCommands = []

  setupCommands.push('$PDGY,N2NET_OFFLINE:$PDGY,TEXT,Digital_Yacht_')
  if (this.isTcp) {
    setupCommands.push('$PDGY,N2NET_MODE,15:$PDGY,ACK,N2NET_MODE')
  }
  setupCommands.push('$PDGY,TX_LIMIT,OFF:$PDGY,') // NACK is ok with old firmware
  setupCommands.push(`${txPgns}:$PDGY,ACK,TX_LIST`)
  setupCommands.push('$PDGY,N2NET_INIT,ALL:$PDGY,ACK,N2NET_INIT,ALL')

  return setupCommands
}

iKonvertStream.prototype._transform = function (
  chunk: any,
  encoding: string,
  done: any
) {
  let line = chunk.toString().trim()
  line = line.substring(0, line.length) // take off the \r

  // An iKonvert that reboots while it streams frames, as an already
  // initialised one does on N2NET_OFFLINE, splices its boot banner onto
  // the unfinished frame line, without a line end (#387). As canboat:
  // find the banner wherever it is in the line.
  const banner = line.indexOf('$PDGY,TEXT,')
  if (banner > 0) {
    this.debug(`boot banner after a cut-off line: ${line}`)
    line = line.substring(banner)
  }

  // A factory reset clears the gateway's settings and both PGN lists.
  // Never put it in the normal setup/retry sequence, even after a reboot.
  if (this.resetPending) {
    if (line.startsWith('$PDGY,NAK,') || Date.now() - this.sentTime > 5000) {
      this.resetPending = false
      this.setupFailed = true
      this.setProviderError('NavLink2 factory reset not acknowledged')
      return done()
    }
    if (line !== '$PDGY,ACK,N2NET_RESET') return done()
    this.resetPending = false
    // Restart at raw mode, after the offline step.
    this.state = 1
    this.expecting = false
  }

  if (line.startsWith('$PDGY,TEXT')) {
    this.debug(line)
    if (this.isSetup || this.setupFailed) {
      this.setupFailed = false
      // The banner after setup: the device rebooted and is offline again.
      // Initialise it again, as canboat does; it is already offline, so
      // this banner answers the first step.
      this.debug('iKonvert rebooted, initialising again')
      this.isSetup = false
      this.cansend = false
      this.state = 0
      this.expecting = true
      this.sentTime = Date.now()
    }
  } else if (line.startsWith('$PDGY,000000,')) {
    const parts = line.split(',')

    //FIXME, camelCase?
    if (this.options.sendNetworkStats && parts[2] && parts[2].length > 0) {
      const pgn = {
        pgn: 0x40100,
        prio: 7,
        dst: 255,
        src: 0,
        'CAN network load': Number(parts[2]),
        Errors: Number(parts[3]),
        'Device count': Number(parts[4]),
        Uptime: Number(parts[5]),
        'Gateway address': Number(parts[6]),
        'Rejected TX requests': Number(parts[7])
      }
      const buf = toPgn(pgn)
      if (buf) {
        this.push(
          `!PDGY,${pgn.pgn},${pgn.prio},${pgn.src},${pgn.dst},0,${buf.toString('base64')}`
        )
      }
      done()
      return
    }
  } else if (line.startsWith('$PDGY,NAK')) {
    console.error(`NavLink2 error ${line.split(',').slice(2).join(': ')}`)
  }

  if (!this.isSetup) {
    this.debug(line)
    let command = this.setupCommands[this.state].split(':')
    if (this.setupFailed) return done()
    if (
      this.isTcp &&
      this.expecting &&
      command[1] === '$PDGY,ACK,TX_LIST' &&
      line === '$PDGY,NAK,ALREADY_INITIALISED'
    ) {
      if (this.allowFactoryReset) {
        this.allowFactoryReset = false
        this.resetPending = true
        this.sentTime = Date.now()
        this.sendString('$PDGY,N2NET_RESET')
      } else {
        this.setupFailed = true
        this.setProviderError('NavLink2 already initialised, TX_LIST rejected')
      }
      return done()
    }

    if (!this.expecting) {
      this.sendString(command[0])
      this.expecting = true
      this.sentTime = Date.now()
      this.debug(`Waiting for ${command[1]}`)
    } else {
      // Status traffic can arrive before the TX_LIMIT reply. Don't let a
      // delayed NAK for that command authorise a destructive recovery.
      const matched =
        this.allowFactoryReset && command[0] === '$PDGY,TX_LIMIT,OFF'
          ? line.startsWith('$PDGY,ACK,TX_LIMIT') ||
            line.startsWith('$PDGY,NAK,')
          : line.startsWith(command[1])
      if (matched) {
        this.state = this.state + 1

        if (this.state == this.setupCommands.length) {
          this.isSetup = true
          this.allowFactoryReset = false
          this.cansend = true
          this.options.app.emit('nmea2000OutAvailable')
          this.debug('Setup completed')
        } else {
          command = this.setupCommands[this.state].split(':')
          this.sendString(command[0])
          this.expecting = true
          this.sentTime = Date.now()
          this.debug(`Waiting for ${command[1]}`)
        }
      } else if (Date.now() - this.sentTime > 5000) {
        // NAKs have no command ID. A late reply after a retry is ambiguous.
        this.allowFactoryReset = false
        this.debug(`Did not receive expected: ${command[1]}, retrying...`)
        this.sendString(command[0])
        this.sentTime = Date.now()
      }
    }
  } else {
    this.push(line)

    if (this.options.app.listenerCount('canboatjs:rawoutput') > 0) {
      this.options.app.emit('canboatjs:rawoutput', line)
    }
  }

  done()
}

iKonvertStream.prototype.end = function () {
  unsubscribeApp(this)
}
