// scripts/run_experiments.js

const DeviceVerifier = artifacts.require("DeviceVerifier");
const DeviceRegistry = artifacts.require("DeviceRegistry");
const ProofGenerator = require('../scripts/generate-proof');
const PUFSimulator = require('../utils/PUFSimulator');
const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');

class ProofCache {
    constructor(timeoutMs = 300000) { // 5-minute cache timeout
        this.cache = new Map();
        this.timeout = timeoutMs;
    }

    getKey(deviceId, challenge) {
        return `${deviceId}-${challenge}`;
    }

    set(deviceId, challenge, proof, publicSignals) {
        const key = this.getKey(deviceId, challenge);
        this.cache.set(key, {
            proof,
            publicSignals,
            timestamp: Date.now()
        });
    }

    get(deviceId, challenge) {
        const key = this.getKey(deviceId, challenge);
        const entry = this.cache.get(key);
        if (!entry) return null;

        if (Date.now() - entry.timestamp > this.timeout) {
            this.cache.delete(key);
            return null;
        }

        return entry;
    }
}

module.exports = async function(callback) {
    try {
        const accounts = await web3.eth.getAccounts();
        let verifier;
        let registry;
        let proofGenerator;
        let pufSimulator;

        // Experiment parameters
        const deviceCount = 10;  // Number of devices per noise level
        const noiseLevels = [0, 0.01, 0.05, 0.1];
        const resultsDir = path.join(__dirname, '../results');
        const resultsFiles = {
            performance: path.join(resultsDir, 'performance_results.csv'),
            reliability: path.join(resultsDir, 'reliability_results.csv'),
            memory: path.join(resultsDir, 'memory_results.csv'),
            transactions: path.join(resultsDir, 'transaction_results.csv')
        };

        // Initialize contracts and dependencies
        verifier = await DeviceVerifier.new();
        registry = await DeviceRegistry.new(accounts[0], verifier.address);
        proofGenerator = new ProofGenerator();
        pufSimulator = new PUFSimulator(undefined, {
            challengeBits: 254,
            responseBits: 254,
            tau: 40
        });
        await pufSimulator.initialize();
        await proofGenerator.setup();

        // Initialize proof cache
        const proofCache = new ProofCache();

        // Ensure results directory exists
        if (!fs.existsSync(resultsDir)) {
            fs.mkdirSync(resultsDir);
        }

        // Initialize results files with headers
        fs.writeFileSync(resultsFiles.performance,
            'Timestamp,DeviceID,NoiseLevel,ProofGenTime,AuthLatency,GasUsed,TotalTime,ProofMode,ResponseDistance,ThresholdAccepted\n');
        fs.writeFileSync(resultsFiles.reliability,
            'Timestamp,DeviceID,NoiseLevel,Success,ErrorType,ResponseDistance,ThresholdAccepted\n');
        fs.writeFileSync(resultsFiles.memory,
            'Timestamp,DeviceID,HeapUsed,HeapTotal,External,ArrayBuffers\n');
        fs.writeFileSync(resultsFiles.transactions,
            'Timestamp,DeviceID,NoiseLevel,TransactionTime,ProofTime,EncryptionTime,GasUsed,ResponseDistance,ThresholdAccepted\n');

        // Helper function to properly format deviceId
        const formatDeviceId = (deviceId) => {
            let hexString = deviceId.startsWith('0x') ? deviceId.slice(2) : deviceId;
            hexString = hexString.padStart(64, '0');
            return '0x' + hexString;
        };

        // Function to simulate encrypted data
        const generateEncryptedData = (data) => {
            // In a real implementation, this would use the recipient's public key
            return web3.utils.soliditySha3(data);
        };

        // Helper function to log memory usage
        const logMemoryUsage = (deviceId) => {
            const usage = process.memoryUsage();
            fs.appendFileSync(resultsFiles.memory,
                `${new Date().toISOString()},${deviceId},${usage.heapUsed},${usage.heapTotal},${usage.external},${usage.arrayBuffers}\n`);
        };

        console.log('Starting experiments...');

        for (const noiseLevel of noiseLevels) {
            console.log(`Testing with noise level: ${noiseLevel}`);

            for (let i = 0; i < deviceCount; i++) {
                try {
                    const experimentStart = performance.now();
                    const deviceId = pufSimulator.generateDeviceId();
                    const input = await pufSimulator.generateCircuitInput(deviceId, noiseLevel);
                    const responseDistance = input.pufMeta.distance;
                    const thresholdAccepted = input.pufMeta.thresholdAccepted;

                    // Try to get proof from cache
                    let cacheEntry = proofCache.get(input.deviceId, input.challenge);
                    let result;
                    let proofGenTime = 0;
                    let proofMode = 'fresh';

                    if (cacheEntry) {
                        // Proof is cached
                        result = {
                            proof: cacheEntry.proof,
                            publicSignals: cacheEntry.publicSignals
                        };
                        proofMode = 'cache_hit';
                    } else {
                        console.log(`Processing device ${i + 1}/${deviceCount} with noise level ${noiseLevel}`);

                        if (!thresholdAccepted) {
                            fs.appendFileSync(resultsFiles.reliability,
                                `${new Date().toISOString()},${input.deviceId},${noiseLevel},false,threshold_reject,${responseDistance},false\n`);
                            continue;
                        }

                        // Generate proof and measure time
                        const proofStartTime = performance.now();
                        result = await proofGenerator.generateProof(input);
                        proofGenTime = performance.now() - proofStartTime;

                        // Cache the proof
                        proofCache.set(input.deviceId, input.challenge, result.proof, result.publicSignals);
                    }

                    // Format deviceId and register device
                    const deviceIdBytes32 = formatDeviceId(input.deviceId);
                    await registry.registerDevice(
                        deviceIdBytes32,
                        web3.utils.keccak256("test-pubkey"),
                        pufSimulator.generateHelperData(input.deviceId, input.challenge),
                        { from: accounts[0] }
                    );

                    // Format proof for contract
                    const proofForContract = {
                        a: [result.proof.pi_a[0], result.proof.pi_a[1]],
                        b: [
                            [result.proof.pi_b[0][1], result.proof.pi_b[0][0]],
                            [result.proof.pi_b[1][1], result.proof.pi_b[1][0]]
                        ],
                        c: [result.proof.pi_c[0], result.proof.pi_c[1]]
                    };

                    // Measure end-to-end authentication transaction latency on Ganache.
                    const verifyStartTime = performance.now();
                    const tx = await registry.authenticate(
                        deviceIdBytes32,
                        proofForContract.a,
                        proofForContract.b,
                        proofForContract.c,
                        result.publicSignals,
                        { from: accounts[0] }
                    );
                    const authLatency = performance.now() - verifyStartTime;

                    // Get authentication result
                    const authEvent = tx.logs.find(log => log.event === 'AuthenticationAttempt');
                    const success = authEvent.args.success;

                    // Proceed to record transaction
                    const txData = "Test transaction data";
                    const encryptStartTime = performance.now();
                    const encryptedData = generateEncryptedData(txData);
                    const dataHash = web3.utils.soliditySha3(txData);
                    const encryptTime = performance.now() - encryptStartTime;

                    const txStartTime = performance.now();
                    const txResult = await registry.recordTransaction(
                        deviceIdBytes32,
                        dataHash,
                        encryptedData,
                        proofForContract.a,
                        proofForContract.b,
                        proofForContract.c,
                        result.publicSignals,
                        { from: accounts[0] }
                    );
                    const txTime = performance.now() - txStartTime;

                    // Log transaction results
                    fs.appendFileSync(resultsFiles.transactions,
                        `${new Date().toISOString()},${input.deviceId},${noiseLevel},${txTime},` +
                        `${proofGenTime},${encryptTime},${txResult.receipt.gasUsed},${responseDistance},${thresholdAccepted}\n`);

                    // Calculate total time
                    const totalTime = performance.now() - experimentStart;

                    // Log performance results
                    fs.appendFileSync(resultsFiles.performance,
                        `${new Date().toISOString()},${input.deviceId},${noiseLevel},${proofGenTime},${authLatency},${tx.receipt.gasUsed},${totalTime},${proofMode},${responseDistance},${thresholdAccepted}\n`);

                    // Log reliability results
                    fs.appendFileSync(resultsFiles.reliability,
                        `${new Date().toISOString()},${input.deviceId},${noiseLevel},${success},none,${responseDistance},${thresholdAccepted}\n`);

                    // Log memory usage
                    logMemoryUsage(input.deviceId);

                    // Add delay between operations
                    await new Promise(resolve => setTimeout(resolve, 500));

                } catch (error) {
                    console.error(`Error in device ${i} with noise ${noiseLevel}:`, error.message);
                    fs.appendFileSync(resultsFiles.reliability,
                        `${new Date().toISOString()},${i},${noiseLevel},false,${error.message},,false\n`);
                }
            }
        }

        console.log('Experiments completed successfully.');
        console.log('Results saved in:', resultsDir);

        callback();
    } catch (error) {
        console.error('Fatal error during experiments:', error);
        callback(error);
    }
};
