post '/api/rebuild' => sub ($c) {
    my $s = $c->stash('session');
    return $c->render(status => 403, json => { success => Mojo::JSON->false, error => 'Forbidden' })
        unless SessionService::is_admin($s);
    my $serial = $c->param('serial');
    my $mods   = $c->param('sw_version_modifiers') // 'STANDARD';
    $c->render(json => FirmwareService::start_rebuild($s, $serial, $mods));
};

get '/api/rebuild_progress' => sub ($c) {
    my $s = $c->stash('session');
    return $c->render(status => 403, json => { success => Mojo::JSON->false, error => 'Forbidden' })
        unless SessionService::is_admin($s);
    my $batch_id = $c->param('batch_id');
    $c->render(json => FirmwareService::rebuild_progress($s, $batch_id));
};

get '/api/ota_firmware' => sub ($c) {
    $c->render(status => 501, text => 'TODO: wire APIOtaFirmware service');
};
