use caseyard::{Command, CommandResult, Error, ScopeError, UnkernelOptions, with_environment};

#[tokio::test]
#[ignore = "requires Nix and caseyard-host-driver-unkernel"]
async fn prints_greeting_scenario() -> Result<(), ScopeError<Error>> {
    with_environment(&UnkernelOptions::default(), |environment| async move {
        let actual = environment
            .run(Command::new(["echo", "hello from e2e"]))
            .await?;
        assert_eq!(
            actual,
            CommandResult {
                exit_code: 0,
                stdout: b"hello from e2e\n".to_vec(),
                stderr: Vec::new(),
            }
        );
        Ok(())
    })
    .await
}

#[tokio::test]
#[ignore = "requires Nix and caseyard-host-driver-unkernel"]
async fn returns_expected_failure_scenario() -> Result<(), ScopeError<Error>> {
    with_environment(&UnkernelOptions::default(), |environment| async move {
        let actual = environment.run(Command::new(["false"])).await?;
        assert_eq!(
            actual,
            CommandResult {
                exit_code: 1,
                stdout: Vec::new(),
                stderr: Vec::new(),
            }
        );
        Ok(())
    })
    .await
}
