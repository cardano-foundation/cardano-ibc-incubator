import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { HistoricalReadOnlyGuard } from '../security/historical-read-only.guard';
import { PacketLaneService } from '../tx/packet-lane.service';

class RegisterVoucherDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(256)
  full_denom: string;

  @IsString()
  @IsNotEmpty()
  signer: string;
}

@Controller('api/cardano/vouchers')
export class VoucherRegistrationController {
  constructor(private readonly lanes: PacketLaneService) {}

  @Post('register')
  @UseGuards(HistoricalReadOnlyGuard)
  @HttpCode(200)
  register(@Body() request: RegisterVoucherDto) {
    return this.lanes.registerVoucher(request.full_denom, request.signer);
  }
}
