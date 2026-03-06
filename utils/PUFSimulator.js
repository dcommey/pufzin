// utils/PUFSimulator.js

const crypto = require('crypto');
const circomlibjs = require('circomlibjs');
const path = require('path');

const FIELD_MODULUS = BigInt('21888242871839275222246405745257275088548364400416034343698204186575808495617');

class PUFSimulator {
    constructor(seed = crypto.randomBytes(32), options = {}) {
        this.seed = seed;
        this.responseMap = new Map();
        this.poseidon = null;
        this.circuitPath = path.join(__dirname, '../circuits/templates/DeviceAuth.circom');
        this.params = {
            challengeBits: options.challengeBits ?? 254,
            responseBits: options.responseBits ?? 254,
            tau: options.tau ?? 40
        };
    }

    async initialize() {
        try {
            // Initialize poseidon hash function
            this.poseidon = await circomlibjs.buildPoseidon();
            console.log('Poseidon initialized successfully');
        } catch (error) {
            console.error('Failed to initialize Poseidon:', error);
            throw error;
        }
    }

    getParameters() {
        return { ...this.params };
    }

    generateFieldElement(bitWidth = 254) {
        const byteLength = Math.ceil(bitWidth / 8);
        const raw = BigInt('0x' + crypto.randomBytes(byteLength).toString('hex'));
        const mask = (BigInt(1) << BigInt(bitWidth)) - BigInt(1);
        return (raw & mask) % FIELD_MODULUS;
    }

    generateChallenge() {
        // Generate a challenge that fits within the configured field-element width.
        return this.generateFieldElement(this.params.challengeBits);
    }

    // Simulate an ideal PUF response using a deterministic but unpredictable function.
    generateIdealResponse(deviceId, challenge) {
        const key = `${deviceId.toString()}-${challenge.toString()}`;

        if (this.responseMap.has(key)) {
            return this.responseMap.get(key);
        }

        // Create a deterministic but random-looking response within the field size
        const buffer = Buffer.concat([
            Buffer.from(this.seed),
            Buffer.from(key)
        ]);

        const response = BigInt('0x' + crypto.createHash('sha256')
            .update(buffer)
            .digest('hex')) % FIELD_MODULUS;

        this.responseMap.set(key, response);
        return response;
    }

    // Backward-compatible alias.
    generateResponse(deviceId, challenge) {
        return this.generateIdealResponse(deviceId, challenge);
    }

    addNoise(response, noiseLevel = 0) {
        if (noiseLevel <= 0) {
            return response;
        }

        const bitWidth = this.params.responseBits;
        const numBitsToFlip = Math.floor(bitWidth * noiseLevel);
        const responseBits = response.toString(2).padStart(bitWidth, '0').split('');
        const flipped = new Set();

        while (flipped.size < numBitsToFlip) {
            const index = Math.floor(Math.random() * bitWidth);
            if (flipped.has(index)) {
                continue;
            }
            flipped.add(index);
            responseBits[index] = responseBits[index] === '0' ? '1' : '0';
        }

        return BigInt('0b' + responseBits.join('')) % FIELD_MODULUS;
    }

    hammingDistance(a, b) {
        const bitWidth = this.params.responseBits;
        let xor = (a ^ b).toString(2).padStart(bitWidth, '0');
        let distance = 0;

        for (const bit of xor) {
            if (bit === '1') {
                distance++;
            }
        }

        return distance;
    }

    evaluateResponse(deviceId, challenge, noiseLevel = 0) {
        const idealResponse = this.generateIdealResponse(deviceId, challenge);
        const observedResponse = this.addNoise(idealResponse, noiseLevel);
        const distance = this.hammingDistance(idealResponse, observedResponse);
        const accepted = distance <= this.params.tau;

        return {
            idealResponse,
            observedResponse,
            distance,
            accepted,
            tau: this.params.tau
        };
    }

    // Generate the expected hash for a given device and challenge
    async generateExpectedHash(deviceId, challenge, response = null) {
        if (!this.poseidon) {
            throw new Error('PUFSimulator not initialized. Call initialize() first.');
        }

        const resolvedResponse = response ?? this.generateIdealResponse(deviceId, challenge);
        const hash = this.poseidon.F.toString(
            this.poseidon([resolvedResponse, challenge])
        );
        return hash;
    }

    // Generate input for the circuit
    async generateCircuitInput(deviceId, noiseLevel = 0) {
        const challenge = this.generateChallenge();
        const measurement = this.evaluateResponse(deviceId, challenge, noiseLevel);
        // The existing circuit proves knowledge of the accepted response value.
        const circuitResponse = measurement.accepted
            ? measurement.idealResponse
            : measurement.observedResponse;
        const expectedHash = await this.generateExpectedHash(deviceId, challenge, circuitResponse);

        return {
            deviceId: deviceId.toString(),
            challenge: challenge.toString(),
            response: circuitResponse.toString(),
            expectedHash: expectedHash.toString(),
            pufMeta: {
                idealResponse: measurement.idealResponse.toString(),
                observedResponse: measurement.observedResponse.toString(),
                distance: measurement.distance,
                thresholdAccepted: measurement.accepted,
                tau: measurement.tau
            }
        };
    }

    // Generate helper data for device registration
    generateHelperData(deviceId, challenge = 'default') {
        // In the prototype this acts as a placeholder commitment to enrollment metadata.
        return '0x' + crypto.createHash('sha256')
            .update(`${deviceId.toString()}:${challenge.toString()}:${this.params.responseBits}:${this.params.tau}`)
            .digest('hex');
    }

    // Generate device ID from "physical" characteristics
    generateDeviceId() {
        return this.generateFieldElement(this.params.challengeBits);
    }
}

// Example usage
async function test() {
    const puf = new PUFSimulator();
    await puf.initialize();
    
    // Generate a new device ID
    const deviceId = puf.generateDeviceId();
    
    // Generate circuit inputs
    const circuitInput = await puf.generateCircuitInput(deviceId);
    
    console.log('Device ID:', deviceId.toString());
    console.log('Circuit Input:', circuitInput);
    
    // Generate helper data for registration
    const helperData = puf.generateHelperData(deviceId);
    console.log('Helper Data:', helperData);

    return {
        deviceId,
        circuitInput,
        helperData
    };
}

if (require.main === module) {
    test().catch(console.error);
}

module.exports = PUFSimulator;
