// A transport must take its handlers off the server's app when it ends,
// and must not add more on every reconnect (#431).

import { EventEmitter } from 'events'

jest.mock('serialport', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter } = require('events')
  class SerialPort extends EventEmitter {
    unpipe() {}
    pipe() {}
    write() {}
    close() {
      this.emit('close')
    }
  }
  return { SerialPort }
})

import { resetSendErrorLog, subscribeApp, unsubscribeApp } from './utilities'
import { ActisenseStream } from './actisense-serial'
import { Ydgw02Stream } from './ydgw02'

const outListeners = (app: EventEmitter) =>
  app.listenerCount('nmea2000out') + app.listenerCount('nmea2000JsonOut')

describe('subscribeApp / unsubscribeApp', () => {
  test('removes exactly the handlers it added', () => {
    const app = new EventEmitter()
    const other = () => undefined
    app.on('nmea2000out', other)
    const owner = {}
    subscribeApp(owner, app, 'nmea2000out', () => undefined)
    subscribeApp(owner, app, 'nmea2000JsonOut', () => undefined)
    expect(outListeners(app)).toBe(3)
    unsubscribeApp(owner)
    expect(app.listeners('nmea2000out')).toEqual([other])
    expect(app.listenerCount('nmea2000JsonOut')).toBe(0)
    unsubscribeApp(owner) // twice is harmless
  })
})

describe('ActisenseStream', () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test('a reconnect replaces its handlers instead of adding more', () => {
    const app = Object.assign(new EventEmitter(), {
      setProviderStatus: () => undefined,
      setProviderError: () => undefined
    })
    const stream: any = new (ActisenseStream as any)({
      device: '/dev/null',
      app
    })
    expect(outListeners(app)).toBe(2)
    stream.serial.emit('close') // the port drops: reconnect later
    jest.advanceTimersByTime(120 * 1000)
    stream.serial.emit('close')
    jest.advanceTimersByTime(120 * 1000)
    expect(outListeners(app)).toBe(2)
  })

  test('end() takes its handlers off and does not reconnect', () => {
    const app = Object.assign(new EventEmitter(), {
      setProviderStatus: () => undefined,
      setProviderError: () => undefined
    })
    const stream: any = new (ActisenseStream as any)({
      device: '/dev/null',
      app
    })
    stream.end() // closing fires 'close'
    jest.advanceTimersByTime(120 * 1000)
    expect(outListeners(app)).toBe(0)
  })
})

describe('Ydgw02Stream', () => {
  test('end() takes its handlers off', () => {
    const app = new EventEmitter()
    const stream: any = new (Ydgw02Stream as any)({ app }, 'network')
    expect(outListeners(app) + app.listenerCount('ydFullRawOut')).toBe(3)
    stream.end()
    expect(outListeners(app) + app.listenerCount('ydFullRawOut')).toBe(0)
  })
})

// A handler runs inside app.emit(): a throw from it must not reach the
// plugin that emitted the PGN, nor stop the other outputs (#604). It is
// logged, not reported with setProviderError, which would show a working
// gateway as in error.
describe('a handler that throws', () => {
  const badHeading = {
    pgn: 127250,
    dst: 255,
    prio: 2,
    fields: { heading: 7 }
  }
  let log: jest.SpyInstance

  beforeEach(() => {
    resetSendErrorLog()
    log = jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    log.mockRestore()
    jest.useRealTimers()
  })

  test('is logged, not a provider error, and later outputs still run', () => {
    const setProviderError = jest.fn()
    const app = Object.assign(new EventEmitter(), { setProviderError })
    subscribeApp(
      { options: { providerId: 'gw' } },
      app,
      'nmea2000JsonOut',
      () => {
        throw new Error('value 7 is outside its range')
      }
    )
    const seen: any[] = []
    subscribeApp({}, app, 'nmea2000JsonOut', (pgn: any) => seen.push(pgn))

    expect(() => app.emit('nmea2000JsonOut', badHeading)).not.toThrow()
    expect(seen).toEqual([badHeading])
    expect(setProviderError).not.toHaveBeenCalled()
    expect(log.mock.calls).toEqual([
      ['gw: error sending outbound PGN 127250: value 7 is outside its range']
    ])
  })

  test('the same error is logged at most once a minute, with a count', () => {
    jest.useFakeTimers()
    const app = new EventEmitter()
    subscribeApp({}, app, 'nmea2000out', () => {
      throw new Error('boom')
    })
    for (let i = 0; i < 5; i++) app.emit('nmea2000out', 'garbage')
    expect(log.mock.calls).toEqual([
      ['error sending nmea2000out message: boom']
    ])
    jest.advanceTimersByTime(60 * 1000)
    app.emit('nmea2000out', 'garbage')
    expect(log.mock.calls[1]).toEqual([
      'error sending nmea2000out message: boom (4 more since last logged)'
    ])
  })

  test('a pgn that cannot be turned into text does not escape', () => {
    const app = new EventEmitter()
    subscribeApp({}, app, 'nmea2000JsonOut', () => {
      throw new Error('boom')
    })
    expect(() =>
      app.emit('nmea2000JsonOut', { pgn: Symbol('x'), fields: {} })
    ).not.toThrow()
    expect(log).toHaveBeenCalledWith(
      'error sending nmea2000JsonOut message: boom'
    )
  })

  test('a real driver: Ydgw02Stream refuses an out-of-range heading', () => {
    const setProviderError = jest.fn()
    const app = Object.assign(new EventEmitter(), {
      setProviderError,
      setProviderStatus: () => undefined
    })
    const stream: any = new (Ydgw02Stream as any)(
      { app, providerId: 'ydgw' },
      'network'
    )
    stream.cansend = () => true
    const written: any[] = []
    stream.sendFrames = (msgs: any) => written.push(msgs)

    expect(() => app.emit('nmea2000JsonOut', badHeading)).not.toThrow()
    expect(written).toEqual([])
    expect(setProviderError).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toMatch(
      /^ydgw: error sending outbound PGN 127250: /
    )
    stream.end()
  })
})
