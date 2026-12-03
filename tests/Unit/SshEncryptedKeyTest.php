<?php

namespace Tests\Unit;

use App\Services\Ssh;
use PHPUnit\Framework\TestCase;

// throwaway keys made for this test (ssh-keygen -t ed25519, passphrase "x" for the second)
const PLAIN = <<<'KEY'
-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACAKtWoF5ZHlLfWLgA83H7MIhCvRXaiTCFER7rjGr+W84AAAAIjZTk1j2U5N
YwAAAAtzc2gtZWQyNTUxOQAAACAKtWoF5ZHlLfWLgA83H7MIhCvRXaiTCFER7rjGr+W84A
AAAEDfBJLZXVxjbwP2CDe0jTBdwULrdSqJoGsZdxlgnJOPywq1agXlkeUt9YuADzcfswiE
K9FdqJMIURHuuMav5bzgAAAABHRlc3QB
-----END OPENSSH PRIVATE KEY-----
KEY;
const LOCKED = <<<'KEY'
-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABBUxsocBN
6z2svGEcGlpC2TAAAAEAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIOev/wf38NjbQh8M
Im/KGwEfVBd9hdoEakKnxYGTFxYxAAAAkLTP8bzKeD/1p1F96JEmJlZMZLcDGDf0uRPlgC
WEm6cqWg1qZYLeW8HPSXjOLYGBCQ8KvN7+0WR/3Gag2XF90iBgxxBSeGL6AeecGoybeWg1
gMdTrakouV4GXPqYsgN4dIZEwKktZacuAWt6U7oEuDARk1w+Qfu/6VvlpR/+AEcQJRTcvP
Fc2mJCQwRYLcU4+Q==
-----END OPENSSH PRIVATE KEY-----
KEY;

class SshEncryptedKeyTest extends TestCase
{
    /** a passphrase is seen from the key header, without running its KDF */
    public function test_passphrase_from_header(): void
    {
        $this->assertFalse(Ssh::encrypted(PLAIN));
        $this->assertTrue(Ssh::encrypted(LOCKED));
        $this->assertTrue(Ssh::encrypted("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n"));
        $this->assertFalse(Ssh::encrypted("-----BEGIN OPENSSH PRIVATE KEY-----\n!!\n-----END OPENSSH PRIVATE KEY-----"));
    }
}
