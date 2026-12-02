import { EventEmitter } from 'events'

// Avoid touching the real on-disk persisted unique number when CanDevice
// starts up.
jest.mock('./persist', () => ({
  getPersistedData: jest.fn(() => undefined),
  savePersistedData: jest.fn()
}))

import { CansubStream } from './cansub'
import { Parser as FromPgn } from './fromPgn'
import { encodeCanId } from './canId'
import { toPgn } from './toPgn'
import { getPlainPGNs } from './utilities'

// A received frame as the SDK's channel emits it.
interface RxFrame {
  arbitration_id: number
  ide: boolean
  is_tx?: boolean
  is_error?: boolean
  is_rtr?: boolean
  data: number[]
}

// A stand-in for the SDK's open CAN channel: the test drives its events and
// reads what was sent.
class FakeChannel extends EventEmitter {
  isOpen = true
  sent: any[] = []

  send(frames: any) {
    this.sent.push(...(Array.isArray(frames) ? frames : [frames]))
  }

  async close() {
    this.isOpen = false
    this.emit('close', { code: 1000, reason: '', byClient: true })
  }

  // The device or the network ended the channel.
  lose() {
    this.isOpen = false
    this.emit('close', { code: 1006, reason: '', byClient: false })
  }

  receive(frames: RxFrame[]) {
    this.emit(
      'frames',
      frames.map((f) => ({
        is_tx: false,
        is_error: false,
        is_rtr: false,
        ...f,
        data: Uint8Array.from(f.data)
      }))
    )
  }
}

// The SDK's openChannel: each call opens a new fake channel.
function fakeSdk() {
  const channels: FakeChannel[] = []
  const openChannel = jest.fn(async (_options: any) => {
    const channel = new FakeChannel()
    channels.push(channel)
    return channel
  })
  return { sdk: { openChannel } as any, openChannel, channels }
}

const flush = () => new Promise((r) => setImmediate(r))

function makeApp() {
  const app = new EventEmitter() as any
  app.setProviderStatus = jest.fn()
  app.setProviderError = jest.fn()
  return app
}

// PGN 127250 Vessel Heading from source 0x23: one frame.
const HEADING = {
  pgn: 127250,
  prio: 2,
  src: 0x23,
  dst: 255,
  fields: {
    sid: 0,
    heading: 1.5708,
    deviation: null,
    variation: null,
    reference: 'Magnetic'
  }
}

describe('CansubStream', () => {
  const created: any[] = []

  afterEach(() => {
    while (created.length) {
      created.pop().end()
    }
  })

  function create(sdk: any, opts: any = {}) {
    const stream = new (CansubStream as any)({
      host: '2c08fbb4-eth.local',
      actAsCanDevice: false,
      _loadSdk: async () => sdk,
      ...opts
    })
    created.push(stream)
    return stream
  }

  async function connect(opts: any = {}) {
    const { sdk, openChannel, channels } = fakeSdk()
    const stream = create(sdk, opts)
    await flush()
    return { stream, openChannel, channels, channel: channels[0] }
  }

  test('requires options.host', () => {
    expect(() => new (CansubStream as any)({})).toThrow(/host/)
  })

  test('opens the channel at 250 kbit/s with the NMEA 2000 sample point', async () => {
    const { openChannel } = await connect({ channel: 2 })

    expect(openChannel).toHaveBeenCalledTimes(1)
    expect(openChannel.mock.calls[0][0]).toEqual({
      host: '2c08fbb4-eth.local',
      channel: 2,
      bitrate: 250000,
      samplePoint: 87.5,
      syncTime: false
    })
  })

  test('reports why the channel could not be opened and tries again', async () => {
    const app = makeApp()
    const { sdk, openChannel } = fakeSdk()
    openChannel.mockRejectedValueOnce(
      Object.assign(new Error('CAN1 is in use'), { code: 'CHANNEL_BUSY' })
    )
    create(sdk, { app, reconnectIntervalMs: 1 })
    await new Promise((r) => setTimeout(r, 20))

    expect(app.setProviderError).toHaveBeenCalledWith(
      undefined,
      'CAN1 is in use'
    )
    expect(openChannel).toHaveBeenCalledTimes(2)
    expect(app.setProviderStatus).toHaveBeenCalledWith(
      undefined,
      'Connected to 2c08fbb4-eth.local channel 1 at 250 kbit/s'
    )
  })

  test('says how to install the SDK when it is missing', async () => {
    const app = makeApp()
    const stream = new (CansubStream as any)({
      app,
      host: 'h',
      _loadSdk: async () => {
        throw Object.assign(
          new Error("Cannot find package '@csselectronics/node-client'"),
          { code: 'ERR_MODULE_NOT_FOUND' }
        )
      }
    })
    created.push(stream)
    await flush()

    expect(app.setProviderError).toHaveBeenCalledWith(
      undefined,
      expect.stringMatching(/npm install @csselectronics\/node-client/)
    )
  })

  test('pushes extended data frames, and drops standard, error and transmitted frames', async () => {
    const { stream, channel } = await connect()
    const pushed: any[] = []
    stream.on('data', (frame: any) => pushed.push(frame))

    channel.receive([
      { arbitration_id: 0x09f11274, ide: true, data: [0, 1, 2, 3, 4, 5, 6, 7] },
      { arbitration_id: 0x123, ide: false, data: [1] },
      { arbitration_id: 0x09f11274, ide: true, is_error: true, data: [] },
      { arbitration_id: 0x09f11274, ide: true, is_tx: true, data: [1] }
    ])

    expect(pushed).toHaveLength(1)
    expect(pushed[0].pgn.pgn).toBe(127250)
    expect(pushed[0].pgn.src).toBe(0x74)
    expect(pushed[0].pgn.prio).toBe(2)
    expect(pushed[0].length).toBe(8)
    expect(pushed[0].data.toString('hex')).toBe('0001020304050607')
  })

  test('passes on address claims from another device that uses our address', async () => {
    const app = makeApp()
    const { stream, channel } = await connect({ app, actAsCanDevice: true })
    stream.candevice.cansend = true
    const src = stream.candevice.address
    const pushed: any[] = []
    stream.on('data', (frame: any) => pushed.push(frame))

    channel.receive([
      {
        arbitration_id: encodeCanId({ pgn: 60928, prio: 6, src, dst: 255 }),
        ide: true,
        data: [1, 2, 3, 4, 5, 6, 7, 8]
      },
      {
        arbitration_id: encodeCanId({ ...HEADING, src }),
        ide: true,
        data: [0, 1, 2, 3, 4, 5, 6, 7]
      }
    ])

    expect(pushed.map((frame) => frame.pgn.pgn)).toEqual([60928])
  })

  test('the analyzer joins fast-packet frames into one message', async () => {
    const { stream, channel } = await connect()
    const parser = new FromPgn({})
    const decoded: any[] = []
    stream.on('data', (frame: any) => {
      const msg = parser.parse(frame)
      if (msg) decoded.push(msg)
    })

    // PGN 129038 AIS Class A Position Report from source 0x2a: 28 bytes, 4
    // fast-packet frames.
    const ais = {
      pgn: 129038,
      prio: 4,
      src: 0x2a,
      dst: 255,
      fields: {
        messageId: 'Scheduled Class A position report',
        repeatIndicator: 'Initial',
        userId: 123456789,
        longitude: 10.2,
        latitude: 56.15,
        positionAccuracy: 'Low',
        raim: 'not in use',
        timeStamp: 'Not available',
        cog: 1.0,
        sog: 2.5
      }
    }
    const frames = getPlainPGNs(toPgn(ais)!, 129038, 0x2a)
    expect(frames.length).toBeGreaterThan(1)
    const id = encodeCanId(ais)
    channel.receive(
      frames.map((data) => ({ arbitration_id: id, ide: true, data: [...data] }))
    )

    expect(decoded).toHaveLength(1)
    expect(decoded[0].pgn).toBe(129038)
    expect(decoded[0].src).toBe(0x2a)
    expect(decoded[0].fields.userId).toBe('123456789')
    expect(decoded[0].fields.latitude).toBeCloseTo(56.15, 5)
  })

  test('sends a PGN as one extended frame', async () => {
    const { stream, channel } = await connect()

    stream.sendPGN({ ...HEADING })

    expect(channel.sent).toHaveLength(1)
    const frame = channel.sent[0]
    expect(frame.arbitration_id).toBe(0x09f11223)
    expect(frame.is_extended).toBe(true)
    expect(frame.is_fd).toBe(false)
    expect(Buffer.from(frame.data)).toEqual(toPgn({ ...HEADING }))
  })

  test('splits a fast-packet PGN into frames', async () => {
    const { stream, channel } = await connect()

    // PGN 126996 Product Information: 134 bytes.
    stream.sendPGN({
      pgn: 126996,
      src: 0x23,
      fields: {
        nmea2000Version: 2.1,
        productCode: 1,
        modelId: 'test',
        softwareVersionCode: '1',
        modelVersion: '1',
        modelSerialCode: '1',
        certificationLevel: 0,
        loadEquivalency: 1
      }
    })

    // Priority 3 by default.
    const id = encodeCanId({ pgn: 126996, prio: 3, src: 0x23, dst: 255 })
    expect(channel.sent).toHaveLength(20)
    for (const frame of channel.sent) {
      expect(frame.arbitration_id).toBe(id)
      expect(frame.data.length).toBe(8)
    }
  })

  test('drops what is sent before the channel is open', async () => {
    const { sdk, openChannel } = fakeSdk()
    let open: (channel: FakeChannel) => void = () => {}
    openChannel.mockImplementationOnce(
      () => new Promise<FakeChannel>((resolve) => (open = resolve))
    )
    const stream = create(sdk)
    await flush()

    stream.sendPGN({ ...HEADING })
    const channel = new FakeChannel()
    open(channel)
    await flush()

    expect(channel.sent).toHaveLength(0)
  })

  test('as a CAN device, sends nothing for the app before its address claim', async () => {
    const app = makeApp()
    const { stream, channel } = await connect({ app, actAsCanDevice: true })
    expect(stream.candevice).toBeDefined()
    const before = channel.sent.length

    app.emit('nmea2000JsonOut', { ...HEADING })

    expect(
      channel.sent.slice(before).map((f: any) => f.arbitration_id)
    ).not.toContain(encodeCanId({ ...HEADING, src: stream.candevice.address }))
  })

  test('opens the channel again after the connection is lost', async () => {
    const app = makeApp()
    const { openChannel, channels, channel } = await connect({
      app,
      reconnectIntervalMs: 1
    })
    expect(app.setProviderStatus).toHaveBeenCalledWith(
      undefined,
      'Connected to 2c08fbb4-eth.local channel 1 at 250 kbit/s'
    )

    channel.lose()
    expect(app.setProviderError).toHaveBeenCalledWith(
      undefined,
      'disconnected, reconnecting...'
    )
    await new Promise((r) => setTimeout(r, 20))

    expect(openChannel).toHaveBeenCalledTimes(2)
    expect(channels).toHaveLength(2)
  })

  test('end() closes the channel without reconnecting', async () => {
    const { stream, openChannel, channel } = await connect({
      reconnectIntervalMs: 1
    })

    stream.end()
    created.pop()
    await new Promise((r) => setTimeout(r, 20))

    expect(channel.isOpen).toBe(false)
    expect(openChannel).toHaveBeenCalledTimes(1)
  })

  test('destroy() closes the channel without reconnecting', async () => {
    const { stream, openChannel, channel } = await connect({
      reconnectIntervalMs: 1
    })

    stream.destroy()
    created.pop()
    await new Promise((r) => setTimeout(r, 20))

    expect(channel.isOpen).toBe(false)
    expect(openChannel).toHaveBeenCalledTimes(1)
  })

  test('closes a channel that opens after end()', async () => {
    const { sdk, openChannel } = fakeSdk()
    let open: (channel: FakeChannel) => void = () => {}
    openChannel.mockImplementationOnce(
      () => new Promise<FakeChannel>((resolve) => (open = resolve))
    )
    const stream = create(sdk, { reconnectIntervalMs: 1 })
    await flush()

    stream.end()
    created.pop()
    const channel = new FakeChannel()
    open(channel)
    await new Promise((r) => setTimeout(r, 20))

    expect(channel.isOpen).toBe(false)
    expect(openChannel).toHaveBeenCalledTimes(1)
  })
})
